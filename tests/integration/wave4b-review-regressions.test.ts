// tests/integration/wave4b-review-regressions.test.ts — Wave 4B 盲审 B1-B3 与非阻塞边界端到端回归套件

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  resolveStepPlan,
  type DriverStartContextPort,
  type V6RoomConfig,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';
import { assessMultiRunDelivery } from '../../packages/sidecar/src/case-advance-helpers.ts';
import type { RunDetailView } from '@ovsr/store';
import type { OvsrActionParseResult, ProtocolTurnContext, ReviewBasis } from '@ovsr/protocol';
import { deriveRunDeliveryAssessmentDisplay } from '../../packages/ui/src/run-observability.ts';
import { deriveCaseDeliverySummary } from '../../packages/ui/src/review-basis-delivery.ts';
import type { BoardCaseDetailProjection, BoardPostProjection, BoardRunProjection } from '@ovsr/protocol/ui';

function initGitRepo(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@ovsr.local'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'OVSR Test'], { cwd: root, stdio: 'pipe' });
  fs.writeFileSync(path.join(root, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'pipe' });
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

test('Wave 4B B2：成员式 single 带 purpose=rework 的首轮隔离写零变更严禁误判 rework 缺前版绕过拦截', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4b-b2-'));
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  const sigDir = path.join(dir, 'signals');
  const dbPath = path.join(dir, 'state.sqlite');
  initGitRepo(repoDir);
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    onStart: (ctrl) => {
      // 隔离 worktree 零文件改动，但正常产出非空正文
      ctrl.settle({ status: 'completed', reason: 'end_turn', reportText: 'done without edits', endTurnReceived: true });
    },
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);
  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const worktreeManager = createWorktreeManager({ baseTempDir: worktreesDir, runsDir });
  const engine = new CaseEngine({
    store,
    signals,
    drivers,
    instanceId: 'inst-w4b-b2',
    runsDir,
    worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    runsDir,
    worktreeManager,
  });

  try {
    const createdWt = await worktreeManager.createWorktree({ repoCwd: repoDir, nameHint: 'w4b-b2' });
    const started = engine.startSingleCase(
      {
        requestId: 'req-b2-member-single-rework-purpose',
        instanceId: 'inst-w4b-b2',
        projectId: 'proj-w4b-b2',
        projectRoot: repoDir,
        frozenCwd: createdWt.worktreeCwd,
        workspace: {
          cwd: createdWt.worktreeCwd,
          checkoutRoot: createdWt.checkoutRoot,
          checkoutKey: createdWt.checkoutKey,
          repoKey: createdWt.repoKey,
          cwdRel: createdWt.cwdRel,
          gitState: 'git',
        },
        workspaceKind: 'worktree',
        baseCommit: createdWt.baseline.commitRef,
        workspaceLifecycleExtra: {
          worktreePath: createdWt.worktreePath,
          worktreeCwd: createdWt.worktreeCwd,
          cwdRel: createdWt.cwdRel,
          sourceCheckoutRoot: repoDir,
        },
        title: '首轮 single 写任务（purpose=rework 反例）',
        brief: '首轮 single 写任务（purpose=rework 反例）',
        adapter: 'agy-acp',
        purpose: 'rework',
        access: 'write',
        canonicalIntent: '{"op":"b2-rework-purpose"}',
      },
      {
        cwd: createdWt.worktreeCwd,
        cwdRel: createdWt.cwdRel,
        checkoutKey: createdWt.checkoutKey,
        ephemeralTriState: 'unspecified',
        worktree: { ...createdWt, sourceCheckoutRoot: repoDir },
      },
    );

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state !== 'running');
    const cs = store.queryCaseStatus(started.caseId)!;
    const rd = store.queryRunDetail(started.runId, 'internal_gather')!;
    assert.equal(rd.status, 'completed');
    assert.equal(cs.state, 'waiting', '首轮 single 零变更绝不可绕过拦截自动闭案');
    assert.equal(cs.exit?.class, 'needs_ruling');
    assert.equal(cs.exit?.reason, 'write_delivery_unverified');
    assert.equal(cs.currentV, 0);
    assert.deepEqual(cs.exit?.suggestedActions, ['close']);
    assert.equal((rd.result?.['reviewBasis'] as Record<string, unknown>)?.['kind'], 'frozen');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4B B3 & 非阻塞 #2：review_loop 无效返工（rework_no_change）在 result.deliveryAssessment、交付帖与 UI 均一致标为无效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4b-b3-'));
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  const sigDir = path.join(dir, 'signals');
  const dbPath = path.join(dir, 'state.sqlite');
  initGitRepo(repoDir);
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  let authorCalls = 0;
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    onStart: (ctrl, ctx: DriverStartContextPort) => {
      if (ctx.memberId === 'author') {
        authorCalls += 1;
        if (authorCalls === 1) {
          // 首轮 implement 真实改文件
          fs.writeFileSync(path.join(ctx.cwd!, 'README.md'), 'v1 change\n', 'utf8');
          ctrl.settle({ status: 'completed', reason: 'end_turn', reportText: 'v1 implemented', endTurnReceived: true });
        } else {
          // 返工轮声称 changed 但实际未做新改动（与上版完全一致）
          ctrl.settle({
            status: 'completed',
            reason: 'end_turn',
            reportText: '已返工。\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
            endTurnReceived: true,
          });
        }
        return;
      }
      // 评审员要求返工
      ctrl.settle({
        status: 'completed',
        reason: 'end_turn',
        reportText: '请修改。\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
        endTurnReceived: true,
      });
    },
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);
  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const worktreeManager = createWorktreeManager({ baseTempDir: worktreesDir, runsDir });
  const engine = new CaseEngine({
    store,
    signals,
    drivers,
    instanceId: 'inst-w4b-b3',
    runsDir,
    worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    runsDir,
    worktreeManager,
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-b3-rework-no-change',
        policy: 'verify_loop',
        maxReworks: 1,
        projectPath: repoDir,
        brief: '验证 rework_no_change 观测一致性',
        workspace: { mode: 'worktree' },
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'worker', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', profile: 'worker', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const cs = store.queryCaseStatus(started.caseId)!;
    assert.equal(cs.exit?.reason, 'rework_no_change');
    const detail = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    const reworkRun = detail.runs.filter((r) => r.memberId === 'author').at(-1)!;
    const reworkRunDetail = store.queryRunDetail(reworkRun.runId, 'internal_gather')!;
    const assessment = reworkRunDetail.result?.['deliveryAssessment'] as Record<string, unknown>;
    assert.ok(assessment, 'rework 写轮应写入 deliveryAssessment');
    assert.equal(assessment['effective'], false, 'rework_no_change 绝不可标 effective: true');
    assert.equal(assessment['reason'], 'rework_no_change');

    // UI Run 概览派生不得标为绿色“交付已核实”
    const uiAssessment = deriveRunDeliveryAssessmentDisplay({
      result: reworkRunDetail.result,
    } as Pick<BoardRunProjection, 'result'>);
    assert.ok(uiAssessment);
    assert.equal(uiAssessment.effective, false);
    assert.equal(uiAssessment.reason, 'rework_no_change');

    // UI Case 交付摘要对未生效交付帖不应展示 “end_turn”，而应回溯真实裁决原因 rework_no_change
    const deliveryPosts = detail.posts.filter((p) => p.kind === 'delivery');
    const reworkPost = deliveryPosts.at(-1)!;
    assert.equal(reworkPost.payload['effective'], false);
    const boardSummary = deriveCaseDeliverySummary({
      compact: {
        caseId: detail.caseId,
        template: detail.template,
        blindReviewPending: false,
        blockingBlind: { blocked: false, state: null, solicitPostId: null },
      },
      full: {
        caseId: detail.caseId,
        template: detail.template,
        currentV: detail.currentV,
        blindReviewPending: false,
        blockingBlind: { blocked: false, state: null, solicitPostId: null },
        posts: detail.posts as unknown as BoardPostProjection[],
        runs: detail.runs.map((r) => ({
          runId: r.runId,
          memberId: r.memberId,
          status: r.status,
          access: r.access,
          purpose: r.purpose,
        })),
      } as unknown as BoardCaseDetailProjection,
      postsIncomplete: false,
      detailStale: false,
    });
    assert.equal(boardSummary?.latestIneffectiveAttempt?.reason, 'rework_no_change');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4B 协议补充边界：retry 绑定第二位 producer 原写者，且遇 unresolvedRunIds 与 blockingBlind 必拒收', () => {
  const plan = compileCasePlan({
    template: 'review_loop',
    brief: 'multi producer retry check',
    members: [
      { id: 'author1', role: 'author', access: 'write', workerId: 'worker', adapter: 'agy-acp' },
      { id: 'author2', role: 'author', access: 'write', workerId: 'heavy-worker', adapter: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
    ],
  });
  const v6Room: V6RoomConfig = {
    version: 6,
    kind: 'room',
    policy: 'verify_loop',
    blind: true,
    nextInlineSlot: 4,
    rosterRevision: 1,
    removedMemberIds: [],
  };

  // 原写者为第二位 producer（author2）时，retry 精确绑定 author2
  const retryAuthor2 = resolveStepPlan({
    plan,
    v6Room,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: {
      class: 'needs_ruling',
      reason: 'write_delivery_unverified',
      anchor: { stage: 'implement', cycle: 0, sourceRunId: 'run-a2' },
    },
    lastRun: { runId: 'run-a2', memberId: 'author2', access: 'write', stage: 'implement', cycle: 0 },
    next: 'retry',
  });
  assert.equal(retryAuthor2.kind, 'launch');
  assert.equal(retryAuthor2.launchKind, 'retry');
  assert.deepEqual(retryAuthor2.targetMembers, ['author2']);
  assert.equal(retryAuthor2.writesWorkspace, true);

  // 存在未释放 unknown 占位 -> retry 必须拒收 STALE_CONTROL/unresolved_runs
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 4,
        unresolvedRunIds: ['run-unk-1'],
        exitFact: {
          class: 'needs_ruling',
          reason: 'write_delivery_unverified',
          anchor: { stage: 'implement', cycle: 0, sourceRunId: 'run-a2' },
        },
        lastRun: { runId: 'run-a2', memberId: 'author2', access: 'write', stage: 'implement', cycle: 0 },
        next: 'retry',
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'unresolved_runs',
  );

  // 存在阻塞盲审 -> retry 必须拒收
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room,
        caseState: 'waiting',
        currentV: 10,
        currentQ: 20,
        remainingRuns: 4,
        unresolvedRunIds: [],
        blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 20 },
        exitFact: {
          class: 'needs_ruling',
          reason: 'write_delivery_unverified',
          anchor: { stage: 'rework', cycle: 1, sourceRunId: 'run-a2' },
        },
        lastRun: { runId: 'run-a2', memberId: 'author2', access: 'write', stage: 'rework', cycle: 1 },
        next: 'retry',
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'blind_review_pending',
  );
});

test('Wave 4B R1：多成员写轮结算期遇停时 deliveryAssessment 与交付帖一致标 effective: false / stopped_during_settlement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4b-r1-'));
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  const sigDir = path.join(dir, 'signals');
  const dbPath = path.join(dir, 'state.sqlite');
  initGitRepo(repoDir);
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    onStart: (ctrl, ctx: DriverStartContextPort) => {
      if (ctx.memberId === 'author') {
        fs.writeFileSync(path.join(ctx.cwd!, 'README.md'), 'real change during settlement stop\n', 'utf8');
      }
      ctrl.settle({ status: 'completed', reason: 'end_turn', reportText: 'implemented v1', endTurnReceived: true });
    },
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);
  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const baseWorktreeManager = createWorktreeManager({ baseTempDir: worktreesDir, runsDir });
  let engineRef: CaseEngine | null = null;
  const worktreeManager = {
    ...baseWorktreeManager,
    freezeDelivery: async (input: Parameters<typeof baseWorktreeManager.freezeDelivery>[0]) => {
      const result = await baseWorktreeManager.freezeDelivery(input);
      if (engineRef) {
        await engineRef.stop({
          requestId: `stop-during-freeze-${input.runId}`,
          runId: input.runId,
        });
      }
      return result;
    },
  };
  const engine = new CaseEngine({
    store,
    signals,
    drivers,
    instanceId: 'inst-w4b-r1',
    runsDir,
    worktreesDir,
    worktreeManager,
  });
  engineRef = engine;
  const service = new SidecarService({
    engine,
    store,
    drivers,
    runsDir,
    worktreeManager,
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-r1-multi-stop-during-settlement',
        policy: 'verify_loop',
        projectPath: repoDir,
        brief: '验证多成员写轮结算期遇停交付评估一致性',
        workspace: { mode: 'worktree' },
        members: [
          { id: 'author', role: 'author', access: 'write', profile: 'worker', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', profile: 'worker', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const cs = store.queryCaseStatus(started.caseId)!;
    const rd = store.queryRunDetail(started.runIds[0]!, 'internal_gather')!;
    const detail = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    const assessment = rd.result?.['deliveryAssessment'] as Record<string, unknown>;
    const deliveryPost = detail.posts.find((p) => p.kind === 'delivery');

    assert.equal(cs.exit?.class, 'interrupted');
    assert.equal(cs.exit?.reason, 'stopped_during_settlement');
    assert.equal(cs.currentV, 0);
    assert.equal(deliveryPost?.payload['effective'], false);
    assert.ok(assessment, '应写入 deliveryAssessment');
    assert.equal(assessment['effective'], false, '多成员结算期遇停绝不可标绿灯 effective: true');
    assert.equal(assessment['reason'], 'stopped_during_settlement');

    const uiAssessment = deriveRunDeliveryAssessmentDisplay({
      result: rd.result,
    } as Pick<BoardRunProjection, 'result'>);
    assert.equal(uiAssessment?.effective, false);
    assert.equal(uiAssessment?.reason, 'stopped_during_settlement');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4B B3 矩阵：assessMultiRunDelivery 对四类返工停靠原因与多成员停止均精准产出 effective: false', () => {
  const baseRun = {
    runId: 'run-rw-1',
    memberId: 'author',
    access: 'write',
  } as unknown as RunDetailView;
  const reworkTc: ProtocolTurnContext = {
    stage: 'rework',
    cycle: 1,
    broadcastPostId: 10,
  };
  const liveBasis: ReviewBasis = { kind: 'live', workspaceId: 'ws-1', note: 'direct' };
  const frozenZeroBasis: ReviewBasis = {
    kind: 'frozen',
    filesPath: 'files.json',
    diffPath: 'diff.patch',
    hasChanges: false,
    changedCount: 0,
    addedCount: 0,
    deletedCount: 0,
    comparedToRunId: 'run-v1',
  };
  const unavailableBasis: ReviewBasis = { kind: 'unavailable', reason: 'previous_delivery_missing' };

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly reviewBasis: ReviewBasis;
    readonly sameAsPreviousDelivery: boolean;
    readonly parsedAction: OvsrActionParseResult;
    readonly expectedReason: string;
  }> = [
    {
      label: 'rework_no_change',
      reviewBasis: frozenZeroBasis,
      sameAsPreviousDelivery: true,
      parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'changed' } },
      expectedReason: 'rework_no_change',
    },
    {
      label: 'rework_outcome_missing',
      reviewBasis: liveBasis,
      sameAsPreviousDelivery: false,
      parsedAction: { ok: false, implicit: false, errorCode: 'missing_outcome' },
      expectedReason: 'rework_outcome_missing',
    },
    {
      label: 'rework_disputed',
      reviewBasis: liveBasis,
      sameAsPreviousDelivery: false,
      parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'disputed' } },
      expectedReason: 'rework_disputed',
    },
    {
      label: 'review_unverified',
      reviewBasis: unavailableBasis,
      sameAsPreviousDelivery: false,
      parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'changed' } },
      expectedReason: 'review_unverified',
    },
  ];

  for (const c of cases) {
    const res = assessMultiRunDelivery({
      runDetail: baseRun,
      tc: reworkTc,
      effectiveStatus: 'completed',
      effectiveReason: 'end_turn',
      reviewBasis: c.reviewBasis,
      sameAsPreviousDelivery: c.sameAsPreviousDelivery,
      parsedAction: c.parsedAction,
      interactionRaw: undefined,
      hasReport: true,
      stoppedDuringSettlement: false,
      isPreStartBlocked: false,
      isCancelledBeforeSend: false,
    });
    assert.ok(res, `${c.label} 应返回 deliveryAssessment`);
    assert.equal(res.effective, false, `${c.label} 不得标 effective: true`);
    assert.equal(res.reason, c.expectedReason, `${c.label} 原因应严格匹配`);
  }
});
