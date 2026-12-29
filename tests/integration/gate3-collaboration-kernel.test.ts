// tests/integration/gate3-collaboration-kernel.test.ts — Gate 3 协作内核全事故接缝集成测试（全离线）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { createRuntimeLayout, createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
  type FakeRunController,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService, startSidecar } from '@ovsr/sidecar';
import { createMcpServer, runWaitOrchestrator, type WaitQueryBackend } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  const opts = { cwd: dir, stdio: 'ignore' as const };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'user.email', 'test@ovsr.local'], opts);
  execFileSync('git', ['config', 'user.name', 'OVSR Test'], opts);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], opts);
  execFileSync('git', ['commit', '-m', 'init'], opts);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

function actionFence(obj: Record<string, unknown>, body = 'done'): string {
  return `${body}\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

function mem(
  id: string,
  role: string,
  adapter: string,
  access: 'read' | 'write',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, role, profile: adapter, adapter, access, ...extra };
}

async function setupEnv(prefix: string, driver: ReturnType<typeof createFakeDriver>, opts?: {
  readonly git?: boolean;
  readonly savepointErrorHook?: (runId: string) => (() => void) | undefined;
}) {
  const root = makeTempDir(prefix);
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  if (opts?.git) initGitRepo(repoDir);
  const store = await openStore(path.join(dataDir, 'overseer-v4.sqlite'));
  const runsDir = path.join(dataDir, 'runs-v4');
  const signalsDir = path.join(dataDir, 'signals');
  const signals = createSignalsStore(signalsDir);
  const worktreeManager = opts?.git
    ? createWorktreeManager({ baseTempDir: path.join(root, 'wt'), runsDir })
    : undefined;
  const registry = new DriverRegistry().registerAdapter(driver);
  const engine = new CaseEngine({
    instanceId: `sc-${prefix}`,
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreeManager,
    savepointErrorHook: opts?.savepointErrorHook,
  });
  const service = new SidecarService({ engine, store, drivers: registry, worktreeManager });
  return { root, repoDir, dataDir, runsDir, signalsDir, store, registry, engine, service };
}

test('Gate3-1：自主 review_loop 全闭环 I1->R1->I2->R2、rework_no_change、rework_outcome_missing、配对预算与 ReviewBasis 三态', async () => {
  let roundNum = 0;
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      if (ctx.memberId === 'author' && ctx.purpose === 'implement') {
        fs.writeFileSync(path.join(ctx.cwd!, 'app.ts'), 'export const v = 2;\n', 'utf8');
        ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'I1 implemented') });
      } else if (ctx.memberId === 'rev1' || ctx.memberId === 'rev2') {
        const isFirstReview = roundNum < 2;
        roundNum += 1;
        ctrl.complete({
          reportText: actionFence(
            { action: 'complete', outcome: isFirstReview && ctx.memberId === 'rev1' ? 'changes_requested' : 'approve' },
            'R',
          ),
        });
      } else if (ctx.memberId === 'author' && ctx.purpose === 'rework') {
        fs.writeFileSync(path.join(ctx.cwd!, 'app.ts'), 'export const v = 3;\n', 'utf8');
        ctrl.complete({ reportText: actionFence({ action: 'complete', outcome: 'changed' }, 'I2 reworked') });
      }
    },
  });
  const { root, repoDir, store, registry, service } = await setupEnv('ovsr-g3-revloop-', driver, { git: true });

  try {
    // 1. worktree 自主闭环 I1 -> R1(changes_requested) -> I2(rework) -> R2(approve) 同段收敛
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-rl-1',
        template: 'review_loop',
        brief: 'implement feature and review',
        projectPath: repoDir,
        workspace: { mode: 'worktree' },
        maxRuns: 10,
        maxReworks: 2,
        members: [
          mem('author', 'author', 'fake', 'write'),
          mem('rev1', 'reviewer', 'fake', 'read'),
          mem('rev2', 'reviewer', 'fake', 'read'),
        ],
      },
    })) as { caseId: string; segment: number };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.segment, 1, '全闭环应在同 segment 内完成');
    assert.equal(st1.exit?.exitClass, 'converged');
    assert.equal(st1.exit?.reason, 'review_approved');
    const detail1 = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 500 })!;
    // 1 implement + 2 R1 + 1 rework + 2 R2 = 6 runs
    assert.equal(detail1.runs.length, 6);
    const deliveries = detail1.posts.filter((p) => p.kind === 'delivery');
    assert.equal(deliveries.length, 2);
    assert.equal((deliveries[0]!.payload['reviewBasis'] as { kind?: string })?.kind, 'frozen');
    assert.equal((deliveries[1]!.payload['reviewBasis'] as { kind?: string })?.kind, 'frozen');

    // 2. worktree frozen 返工零变更（与上一版完全相同）-> rework_no_change
    const noChangeDriver = createFakeDriver({
      id: 'fake-nochange',
      capabilities: { stop: 'process', supportsWorktree: true },
      onStart: async (ctrl, ctx) => {
        await ctrl.triggerBeforeSend();
        await ctrl.triggerStarted();
        if (ctx.purpose === 'implement') {
          fs.writeFileSync(path.join(ctx.cwd!, 'app.ts'), 'export const v = 10;\n', 'utf8');
          ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'I1') });
        } else if (ctx.purpose === 'review') {
          ctrl.complete({
            reportText: actionFence({ action: 'complete', outcome: 'changes_requested' }, 'fix'),
          });
        } else {
          // 返工不修改文件，即使声称 changed 也必判 rework_no_change
          ctrl.complete({
            reportText: actionFence({ action: 'complete', outcome: 'changed' }, 'claimed changed'),
          });
        }
      },
    });
    registry.registerAdapter(noChangeDriver);

    const started2 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-rl-2',
        template: 'review_loop',
        brief: 'no change rework test',
        projectPath: repoDir,
        workspace: { mode: 'worktree' },
        maxRuns: 8,
        maxReworks: 2,
        members: [
          mem('author', 'author', 'fake-nochange', 'write'),
          mem('rev1', 'reviewer', 'fake-nochange', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started2.caseId)?.state === 'waiting');
    const st2 = store.queryCaseStatus(started2.caseId)!;
    assert.equal(st2.exit?.exitClass, 'needs_ruling');
    assert.equal(st2.exit?.reason, 'rework_no_change');
    assert.equal(st2.exit?.anchor.deliveryPostId, undefined, 'rework_no_change 归档交付不得写入 anchor.deliveryPostId');

    // 3. direct 模式 live ReviewBasis 返工漏写 outcome -> rework_outcome_missing
    const liveDriver = createFakeDriver({
      id: 'fake-live',
      onStart: async (ctrl, ctx) => {
        await ctrl.triggerBeforeSend();
        await ctrl.triggerStarted();
        if (ctx.purpose === 'implement') {
          ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'I1 direct') });
        } else if (ctx.purpose === 'review') {
          ctrl.complete({
            reportText: actionFence({ action: 'complete', outcome: 'changes_requested' }, 'fix'),
          });
        } else {
          // 漏写 outcome
          ctrl.complete({ reportText: 'I fixed it without action fence' });
        }
      },
    });
    registry.registerAdapter(liveDriver);

    const started3 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-rl-3',
        template: 'review_loop',
        brief: 'direct live rework missing outcome',
        projectPath: repoDir,
        maxRuns: 8,
        maxReworks: 2,
        members: [
          mem('author', 'author', 'fake-live', 'write'),
          mem('rev1', 'reviewer', 'fake-live', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started3.caseId)?.state === 'waiting');
    const st3 = store.queryCaseStatus(started3.caseId)!;
    assert.equal(st3.exit?.exitClass, 'needs_ruling');
    assert.equal(st3.exit?.reason, 'rework_outcome_missing');
    const d3 = store.queryCaseDetail(started3.caseId, { viewer: 'internal_gather', limit: 500 })!;
    const liveDelivery = d3.posts.find((p) => p.kind === 'delivery');
    assert.equal((liveDelivery?.payload['reviewBasis'] as { kind?: string })?.kind, 'live');
    // 关闭 direct 案以释放 repoDir 归属锁，再启下一 direct 案验证配对预算
    await service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-g3-rl-3-close', caseId: started3.caseId, expectedRevision: st3.revision },
    });

    // 4. 1 + reviewers.length 配对预算门禁：maxRuns=5（I1=1, R1=2 剩 2 < 1+2=3）-> budget_exhausted
    const budgetDriver = createFakeDriver({
      id: 'fake-budget',
      onStart: async (ctrl, ctx) => {
        await ctrl.triggerBeforeSend();
        await ctrl.triggerStarted();
        if (ctx.purpose === 'implement') {
          ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'I1') });
        } else {
          ctrl.complete({
            reportText: actionFence({ action: 'complete', outcome: 'changes_requested' }, 'fix'),
          });
        }
      },
    });
    registry.registerAdapter(budgetDriver);

    const started4 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-rl-4',
        template: 'review_loop',
        brief: 'paired budget check',
        projectPath: repoDir,
        maxRuns: 5,
        maxReworks: 2,
        members: [
          mem('author', 'author', 'fake-budget', 'write'),
          mem('rev1', 'reviewer', 'fake-budget', 'read'),
          mem('rev2', 'reviewer', 'fake-budget', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started4.caseId)?.state === 'waiting');
    const st4 = store.queryCaseStatus(started4.caseId)!;
    assert.equal(st4.exit?.exitClass, 'needs_ruling');
    assert.equal(st4.exit?.reason, 'budget_exhausted');
    assert.equal(st4.remainingRuns, 2);

    // 5. unavailable ReviewBasis：全员显式 approve 亦必降为 review_unverified（绝不误收敛为 review_approved）
    await service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-g3-rl-4-close', caseId: started4.caseId, expectedRevision: st4.revision },
    });
    const [{ buildUnavailableReviewBasis }, { compileCasePlan, decideReviewGather }] = await Promise.all([
      import('@ovsr/drivers'),
      import('@ovsr/protocol'),
    ]);
    const unavailDecision = decideReviewGather({
      plan: compileCasePlan({
        template: 'review_loop',
        brief: 'unavailable basis check',
        members: [
          { id: 'a', role: 'author', profile: 'fake', adapter: 'fake', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'fake', adapter: 'fake', access: 'read' },
        ],
      }),
      replies: [{ memberId: 'r1', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } }],
      reviewBasis: buildUnavailableReviewBasis('worktree_freeze_unavailable'),
      reworksUsed: 0,
      remainingRuns: 5,
      cycle: 0,
    });
    assert.equal(unavailDecision.kind, 'wait');
    assert.equal(unavailDecision.exitFact.reason, 'review_unverified');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gate3-2：盲审齐卷前全 10 个 query 视图与 overseer_wait 零泄漏 + 历史失败盲审持续封存但不禁言后续顾问', async () => {
  const controllers = new Map<string, FakeRunController>();
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      controllers.set(`${ctx.memberId}:${ctx.runId}`, ctrl);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted({ activityText: `SECRET_ACTIVITY_${ctx.memberId}` });
    },
  });
  const { root, repoDir, signalsDir, store, service } = await setupEnv('ovsr-g3-blind-', driver);

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-blind-1',
        template: 'consult',
        brief: 'blind consult leak test',
        projectPath: repoDir,
        independentReview: true,
        maxRuns: 8,
        members: [
          mem('adv1', 'advisor', 'fake', 'read'),
          mem('adv2', 'advisor', 'fake', 'read'),
        ],
      },
    })) as { caseId: string; runIds: string[]; solicitPostId: number };

    await waitUntil(() => controllers.size === 2);
    const adv1Ctrl = [...controllers.entries()].find(([k]) => k.startsWith('adv1:'))![1];
    const adv2Ctrl = [...controllers.entries()].find(([k]) => k.startsWith('adv2:'))![1];

    // adv1 先交卷，adv2 仍在途 -> 盲审未齐卷
    adv1Ctrl.complete({ reportText: 'TOP_SECRET_BLIND_ANSWER_ADV1' });
    await waitUntil(() => store.queryRunStatus(adv1Ctrl.runId, 'internal_gather')?.status === 'completed');

    const internalDetail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 500 })!;
    const adv1ReplyPost = internalDetail.posts.find((p) => p.kind === 'reply' && p.fromMember === 'adv1')!;
    assert.ok(adv1ReplyPost);

    // 逐一核验全 10 个 query 视图去敌手硬锁后外部直接可见，同时保留 Worker 独立来源隔离
    const qProjects = await service.handleCall({ op: 'query', input: { view: 'projects', includeActivity: true, includeWorkers: true } });
    const qList = await service.handleCall({ op: 'query', input: { view: 'list', detail: 'compact' } });
    const qStatus = await service.handleCall({ op: 'query', input: { view: 'status', runId: adv1Ctrl.runId } });
    const qDetail = await service.handleCall({ op: 'query', input: { view: 'detail', runId: adv1Ctrl.runId } });
    const qArtByRun = (await service.handleCall({ op: 'query', input: { view: 'artifact', runId: adv1Ctrl.runId } })) as Record<string, unknown>;
    const qArtByPost = (await service.handleCall({ op: 'query', input: { view: 'artifact', postId: adv1ReplyPost.id } })) as Record<string, unknown>;
    const qReq = await service.handleCall({ op: 'query', input: { view: 'request', requestId: 'req-g3-blind-1' } });
    const qCaseList = await service.handleCall({ op: 'query', input: { view: 'case_list' } });
    const qCaseStatus = (await service.handleCall({ op: 'query', input: { view: 'case_status', caseId: started.caseId } })) as Record<string, unknown>;
    const qCaseDetail = await service.handleCall({ op: 'query', input: { view: 'case_detail', caseId: started.caseId } });

    const serializedAll = JSON.stringify({
      qProjects, qList, qStatus, qDetail, qArtByRun, qArtByPost, qReq, qCaseList, qCaseStatus, qCaseDetail,
    });
    assert.equal(serializedAll.includes('TOP_SECRET_BLIND_ANSWER_ADV1'), true, '外部视图去硬锁后应直接返回盲审报告正文');
    assert.equal(serializedAll.includes('SECRET_ACTIVITY_adv2'), true, '外部视图去硬锁后应直接返回在途盲审实时活动');
    assert.equal(qArtByRun['hidden'], false);
    assert.equal(String(qArtByRun['content'] ?? '').includes('TOP_SECRET_BLIND_ANSWER_ADV1'), true);
    assert.equal(qArtByPost['hidden'], false);
    assert.equal(String(qArtByPost['content'] ?? '').includes('TOP_SECRET_BLIND_ANSWER_ADV1'), true);
    assert.equal(qCaseStatus['blindReviewPending'], true);
    assert.equal((qCaseStatus['blockingBlind'] as { blocked?: boolean; state?: string })?.blocked, true);
    assert.equal((qCaseStatus['blockingBlind'] as { state?: string })?.state, 'in_flight');
    // Worker 来源资格判定独立拦截未广播盲审 Run
    assert.equal(store.checkRunEligibleForWorkerSource(adv1Ctrl.runId).eligible, false);

    // reconcile 不再因盲审报 blind_review_pending（本例 fake 驱动仍报不支持适配器）
    await assert.rejects(
      () => service.handleCall({ op: 'query', input: { view: 'reconcile', runId: adv1Ctrl.runId } }),
      (err: unknown) => err instanceof ContractError && err.reason !== 'blind_review_pending',
    );

    // overseer_wait 在盲审在途期间保留轻提示
    const waitRes = await runWaitOrchestrator(
      { targets: [{ kind: 'run', runId: adv1Ctrl.runId }, { kind: 'run', runId: adv2Ctrl.runId }], mode: 'any', timeoutSec: 1 },
      { backend: { queryRequest: async (id) => store.queryRequest(id), queryRunStatus: async (id) => store.queryRunStatus(id), queryCaseStatus: async (id) => store.queryCaseStatus(id) }, signalsDir },
    );
    assert.ok(waitRes);
    // adv2 失败 -> failed_incomplete：外部 blindReviewPending=false/blocked=false，Worker 仍隔离
    adv2Ctrl.fail('network_error');
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const failedStatus = store.queryCaseStatus(started.caseId)!;
    assert.equal(failedStatus.blindReviewPending, false);
    assert.equal(failedStatus.blockingBlind.state, 'failed_incomplete');
    assert.equal(failedStatus.blockingBlind.blocked, false);
    assert.equal(store.checkRunEligibleForWorkerSource(adv1Ctrl.runId).eligible, false);
    const artVisible = (await service.handleCall({ op: 'query', input: { view: 'artifact', runId: adv1Ctrl.runId } })) as Record<string, unknown>;
    assert.equal(artVisible['hidden'], false);
    assert.equal(String(artVisible['content'] ?? '').includes('TOP_SECRET_BLIND_ANSWER_ADV1'), true);
    // W3 原 Q1 补跑严禁附带 message 篡改原冻结输入，补跑说明应使用 reason
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: { action: 'resume', requestId: 'req-g3-blind-resume-reject', caseId: started.caseId, expectedRevision: failedStatus.revision, next: 'continue', targetMembers: ['adv2'], message: 'follow up after failed blind consult' },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'reuse_solicit_forbids_message',
    );
    const resumed = (await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-g3-blind-resume', caseId: started.caseId, expectedRevision: failedStatus.revision, next: 'continue', targetMembers: ['adv2'], reason: 'follow up after failed blind consult' },
    })) as { state: string; runIds?: string[]; plan?: { reuseSolicitPostId?: number; kind?: string } };
    assert.equal(resumed.state, 'running');
    assert.equal(resumed.runIds?.length, 1);
    assert.equal(resumed.plan?.kind, 'review');
    assert.equal(resumed.plan?.reuseSolicitPostId, started.solicitPostId);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gate3-3：salon unanimous 同公开轮全员显式 complete 收敛（顾问不计票、盲写轮不收敛、隐式完成清票）', async () => {
  const turnLog: string[] = [];
  let p1Turns = 0;
  let p2Turns = 0;
  let storeRef: Awaited<ReturnType<typeof openStore>> | null = null;
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      const rd = storeRef!.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = rd.input['turnContext'] as { stage?: string; round?: number } | undefined;
      turnLog.push(`${ctx.memberId}:${tc?.stage}:r${tc?.round ?? 0}`);
      if (tc?.stage === 'salon_blind') {
        ctrl.complete({ reportText: actionFence({ action: 'complete' }, `blind ${ctx.memberId}`) });
        return;
      }
      if (ctx.memberId === 'p1') {
        p1Turns += 1;
        ctrl.complete({ reportText: actionFence({ action: 'complete' }, `p1 turn ${p1Turns}`) });
        return;
      }
      if (ctx.memberId === 'p2') {
        p2Turns += 1;
        ctrl.complete({
          reportText: p2Turns === 1 ? 'p2 implicit complete clears votes' : actionFence({ action: 'complete' }, 'p2 explicit'),
        });
      }
    },
  });
  const { root, repoDir, store, service } = await setupEnv('ovsr-g3-salon-', driver);
  storeRef = store;

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-salon-1',
        template: 'salon',
        brief: 'unanimous salon convergence test',
        projectPath: repoDir,
        startMode: 'blind_parallel',
        salonEnd: 'unanimous',
        maxRuns: 12,
        members: [
          mem('p1', 'peer', 'fake', 'read'),
          mem('p2', 'peer', 'fake', 'read'),
          mem('adv', 'advisor', 'fake', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(started.caseId)!;
    assert.equal(st.exit?.exitClass, 'converged');
    assert.equal(st.exit?.reason, 'salon_converged');
    // 顾问 adv 不进入公开轮计票席
    assert.equal(turnLog.some((entry) => entry.startsWith('adv:')), false);
    // 顺序核验：先盲写第 1 轮（p1+p2），未收敛 -> 公开第 2 轮（p1 显式 + p2 隐式清票）-> 公开第 3 轮（p1+p2 全票收敛）
    assert.ok(turnLog.includes('p1:salon_blind:r1'));
    assert.ok(turnLog.includes('p2:salon_blind:r1'));
    assert.ok(turnLog.includes('p1:salon_turn:r2'));
    assert.ok(turnLog.includes('p2:salon_turn:r2'));
    assert.ok(turnLog.includes('p1:salon_turn:r3'));
    assert.ok(turnLog.includes('p2:salon_turn:r3'));
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gate3-4：ask_peer 深度 1 / N+1 预扣 / return_holds_json 返航与同树 handover（前任停稳后移交不建新树）', async () => {
  let sawReturnHoldDuringAsk = false;
  let remainingDuringAsk = -1;
  let authorRunCount = 0;
  let storeRef: Awaited<ReturnType<typeof openStore>> | null = null;
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      const rd = storeRef!.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = rd.input['turnContext'] as { stage?: string; via?: string } | undefined;

      if (ctx.memberId === 'm1' && tc?.via !== 'ask_return') {
        authorRunCount += 1;
        ctrl.complete({ reportText: actionFence({ action: 'ask_peer', to: 'm2', question: 'check API' }, 'm1 ask') });
      } else if (ctx.memberId === 'm2' && tc?.via === 'ask_reply') {
        const cd = storeRef!.queryCaseDetail(ctx.caseId, { viewer: 'internal_gather', limit: 500 })!;
        sawReturnHoldDuringAsk = Object.keys(cd.returnHolds).length === 1;
        remainingDuringAsk = cd.remainingRuns;
        ctrl.complete({ reportText: 'API contract verified by m2' });
      } else if (ctx.memberId === 'm1' && tc?.via === 'ask_return') {
        ctrl.complete({ reportText: actionFence({ action: 'handover', to: 'm2', nextStep: 'finalize in same tree' }, 'm1 handover') });
      } else if (ctx.memberId === 'm2' && tc?.via === 'handover') {
        ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'm2 finished') });
      } else if (ctx.memberId === 'rev') {
        ctrl.complete({ reportText: actionFence({ action: 'complete', outcome: 'approve' }, 'rev ok') });
      }
    },
  });
  const { root, repoDir, store, service } = await setupEnv('ovsr-g3-peer-', driver);
  storeRef = store;

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-peer-1',
        template: 'review_loop',
        brief: 'ask_peer and same-tree handover test',
        projectPath: repoDir,
        peerMode: 'end_turn',
        maxRuns: 10,
        members: [
          mem('m1', 'author', 'fake', 'write', { canAsk: ['m2'], canHandover: ['m2'] }),
          mem('m2', 'author', 'fake', 'write'),
          mem('rev', 'reviewer', 'fake', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(started.caseId)!;
    assert.equal(st.exit?.exitClass, 'converged');
    assert.equal(st.exit?.reason, 'review_approved');
    assert.equal(authorRunCount, 1);
    assert.equal(sawReturnHoldDuringAsk, true, 'ask_peer 期间 return_holds_json 必须登记返航额度');
    // 初始 10 - m1(1) - ask_peer(N+1=2) = 7
    assert.equal(remainingDuringAsk, 7);
    // 后续 ask_return 消耗 hold(0 扣款) + handover m2(1) + rev(1) => 剩余 5
    assert.equal(st.remainingRuns, 5);

    const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 500 })!;
    assert.deepEqual(detail.returnHolds, {}, 'ask_return 完成后 return_holds_json 必须清空');
    assert.equal(detail.workspaces.length, 1, '同树 handover 严禁自动新建工作树');
    const m1Run = store.queryRunDetail(detail.runs[0]!.runId, 'internal_gather')!;
    const handoverRun = detail.runs
      .map((r) => store.queryRunDetail(r.runId, 'internal_gather')!)
      .find((r) => (r.input['turnContext'] as { via?: string })?.via === 'handover')!;
    assert.equal(handoverRun.workspaceId, m1Run.workspaceId, '交接后继必须复用前任同一工作区');
    assert.equal(handoverRun.access, 'write');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gate3-5：SAVEPOINT 端到端故障注入 + resolveResumePlan 歧义 Fail-Closed + publish 原子解封', async () => {
  let injectOnce = true;
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      ctrl.complete({
        reportText:
          ctx.purpose === 'implement'
            ? actionFence({ action: 'complete' }, 'I1 delivery preserved')
            : actionFence({ action: 'complete', outcome: 'approve' }, 'rev ok'),
      });
    },
  });
  const { root, repoDir, store, service } = await setupEnv('ovsr-g3-sp-', driver, {
    savepointErrorHook: () => {
      if (!injectOnce) return undefined;
      injectOnce = false;
      return () => {
        throw new ContractError(ERROR_CODES.BUSY, '模拟 SAVEPOINT 写锁故障', { reason: 'workspace_busy' });
      };
    },
  });

  try {
    // 1. SAVEPOINT 故障注入：I1 交付已落库（currentV > 0），但后继评审预留回滚，无半批 Run 或孤儿征询帖
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-g3-sp-1',
        template: 'review_loop',
        brief: 'savepoint fault injection',
        projectPath: repoDir,
        maxRuns: 8,
        members: [
          mem('author', 'author', 'fake', 'write'),
          mem('rev1', 'reviewer', 'fake', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const stSp = store.queryCaseStatus(started.caseId)!;
    assert.equal(stSp.exit?.exitClass, 'fault');
    assert.equal(stSp.exit?.reason, 'workspace_busy');
    assert.ok(stSp.currentV > 0, '外层交付事实必须在 SAVEPOINT 回滚后保留');
    assert.equal(stSp.currentQ, 0, '回滚后不得遗留孤儿 currentQ');
    assert.equal(stSp.remainingRuns, 7, '回滚后不得错误扣减后继评审预算');

    // 2. 恢复进入评审 -> 齐卷收敛 review_approved -> 省略 next 歧义必 Fail-Closed 报 ruling_direction_required
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-g3-sp-res-rev',
        caseId: started.caseId,
        expectedRevision: stSp.revision,
        next: 'review',
      },
    });
    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting';
    });
    const stApproved = store.queryCaseStatus(started.caseId)!;
    assert.equal(stApproved.exit?.reason, 'review_approved');

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-g3-ambig',
            caseId: started.caseId,
            expectedRevision: stApproved.revision,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'ruling_direction_required',
    );

    // 3. publish 原子解封：盲审齐卷但暂未公开（模拟 ready_to_publish 后经 case(resume, next='publish') 解封零新 Run）
    const cPub = store.startMultiMemberCase({
      requestId: 'req-g3-pub-start',
      instanceId: 'sc-g3-5',
      projectId: 'proj-pub',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: {
        cwd: repoDir,
        checkoutRoot: repoDir,
        checkoutKey: `dir:${repoDir.toLowerCase()}`,
        repoKey: `dir:${repoDir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      planInput: {
        template: 'consult',
        brief: 'publish unseal test',
        independentReview: true,
        members: [{ id: 'adv1', role: 'advisor', profile: 'fake', adapter: 'fake', access: 'read' }],
      },
    });
    // 仅记录回复但不写 gather 广播，且将 Case 暂停 -> 处于 ready_to_publish 状态
    store.settleRunAndAdvanceWithSavepoint({
      runId: cPub.runIds[0]!,
      instanceId: 'sc-g3-5',
      status: 'completed',
      result: { summary: 'blind summary', preview: 'SECRET_READY_TO_PUBLISH' },
      reply: { refPostId: cPub.solicitPostId!, payload: { preview: 'SECRET_READY_TO_PUBLISH' } },
      planAdvance: () => null,
    });
    const paused = store.pauseCase({ requestId: 'req-g3-pub-pause', caseId: cPub.caseId });
    const beforePub = store.queryCaseStatus(cPub.caseId)!;
    assert.equal(beforePub.blockingBlind.state, 'ready_to_publish');
    assert.equal(JSON.stringify(service.handleCall({ op: 'query', input: { view: 'case_detail', caseId: cPub.caseId } })).includes('SECRET_READY_TO_PUBLISH'), false);

    const pubRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-g3-pub-exec',
        caseId: cPub.caseId,
        expectedRevision: paused.revision,
        next: 'publish',
      },
    })) as { state: string; next: string; runIds?: string[]; broadcastPostId?: number };

    assert.equal(pubRes.state, 'waiting');
    assert.equal(pubRes.next, 'publish');
    assert.deepEqual(pubRes.runIds, []);
    assert.ok(typeof pubRes.broadcastPostId === 'number' && pubRes.broadcastPostId >= 1);

    const afterPubDetail = await service.handleCall({
      op: 'query',
      input: { view: 'case_detail', caseId: cPub.caseId },
    });
    assert.equal(JSON.stringify(afterPubDetail).includes('SECRET_READY_TO_PUBLISH'), true, 'publish 必须原子解封答卷');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gate3-MCP：5 核心工具全量经 createMcpServer 验证 case 5 动作与 query 10 视图端到端接线', async () => {
  const root = makeTempDir('ovsr-g3-mcp-');
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  const layout = createRuntimeLayout({ profile: 'next', rootDir: root, pluginDataDir: dataDir });
  const env = createNonWorkerEnv();
  const mcpRegistry = new DriverRegistry().registerAdapter(createFakeDriver({ id: 'fake', capabilities: { stop: 'process' }, defaultScript: { autoSettle: true, outcome: { status: 'completed', summary: 'ok', reportText: 'ok', endTurnReceived: true } } }));
  const sidecar = await startSidecar({ layout, env, driverRegistry: mcpRegistry });

  try {
    const mcp = createMcpServer({ layout, env });
    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      return (resp?.result as { structuredContent: { ok: boolean; data: Record<string, unknown> } }).structuredContent;
    };
    await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

    const started = await callTool(2, 'overseer_case', {
      action: 'start',
      requestId: 'req-mcp-g3-1',
      template: 'consult',
      brief: 'mcp consult test',
      projectPath: repoDir,
      members: [mem('adv1', 'advisor', 'fake', 'read'), mem('adv2', 'advisor', 'fake', 'read')],
    });
    assert.equal(started.ok, true);
    const caseId = String(started.data['caseId']);
    const waitId = String(started.data['waitId']);

    const waited = await callTool(3, 'overseer_wait', {
      targets: [{ kind: 'case', caseId, waitId }],
      mode: 'all',
      timeoutSec: 5,
    });
    const item0 = (waited.data['items'] as Array<{ state: string; exit?: { class: string; reason: string } }>)[0];
    assert.equal(item0?.state, 'standby');
    assert.equal(item0?.exit?.class, 'converged');
    assert.equal(item0?.exit?.reason, 'consult_gathered');

    const status = await callTool(4, 'overseer_query', { view: 'case_status', caseId });
    const closed = await callTool(5, 'overseer_case', {
      action: 'close',
      requestId: 'req-mcp-g3-close',
      caseId,
      expectedRevision: Number(status.data['revision']),
      summary: 'accepted consult results',
    });
    assert.equal(closed.data['state'], 'closed');
  } finally {
    await sidecar.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
