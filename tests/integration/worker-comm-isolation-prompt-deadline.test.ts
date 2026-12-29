// tests/integration/worker-comm-isolation-prompt-deadline.test.ts — Wave 3–4 worktree 只读隔离与 ask_reply/ask_human 上下文集成回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compileCasePlan,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { STATIC_DRIVER_CAPABILITIES } from '@ovsr/drivers';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { PeerInlineHub } from '@ovsr/sidecar';
import { buildLaunchRequestForStoredRun } from '../../packages/sidecar/src/case-engine-multi.ts';
import { buildMultiMemberPromptBundle } from '../../packages/sidecar/src/case-prompt.ts';
import { finalizeRunDeliveryArtifacts } from '../../packages/sidecar/src/dispatch-context.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string, cwdRel = '.') {
  return {
    cwd: cwdRel === '.' ? dir : normalizeWinPath(path.join(dir, cwdRel)),
    checkoutRoot: dir,
    checkoutKey: `git:${foldPathKey(dir)}`,
    repoKey: `git:${foldPathKey(dir)}/.git`,
    cwdRel,
    gitState: 'git' as const,
  };
}

function makeStubDriver(id: 'agy-acp' | 'codex-gpt'): DriverPort {
  const staticCaps = STATIC_DRIVER_CAPABILITIES[id];
  return {
    id,
    capabilities: { stop: staticCaps.stop },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: false,
        async stop(): Promise<StopEvidence | null> {
          return null;
        },
        wait: async (): Promise<DriverRunOutcomePort> => ({ status: 'completed', reason: 'end_turn' }),
      };
    },
  };
}

function makeRegistry(drivers: readonly DriverPort[]): DriverRegistryPort {
  const map = new Map(drivers.map((d) => [d.id, d]));
  return {
    hasAdapter: (id) => map.has(id),
    getAdapter: (id) => map.get(id)!,
    resolveEffectiveCapabilities: (id) => {
      const d = map.get(id)!;
      const staticCaps =
        d.id === 'codex-gpt' ? STATIC_DRIVER_CAPABILITIES['codex-gpt'] : STATIC_DRIVER_CAPABILITIES['agy-acp'];
      return {
        ok: true,
        capabilities: staticCaps,
        unsatisfied: [],
        warnings: [],
      };
    },
    disposeAll: async () => {},
  };
}

test('Wave 3：worktree 本案只读隔离（含单发恢复评审与 caseCwdRel 保真）、不误杀显式只读 reuse 及防误写 live ReviewBasis', async () => {
  const dir = makeTempDir('ovsr-w3-wt-');
  const sourceRoot = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wt-author');
  fs.mkdirSync(path.join(sourceRoot, 'packages', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(wtRoot, 'packages', 'sub'), { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const hub = new PeerInlineHub({
    instanceId: 'sc-w3',
    store,
    drivers: makeRegistry([makeStubDriver('agy-acp')]),
    launchChildRun: () => true,
    cancelChildRun: () => {},
  });

  try {
    const wtWs = {
      cwd: normalizeWinPath(path.join(wtRoot, 'packages', 'sub')),
      checkoutRoot: wtRoot,
      checkoutKey: `git:${foldPathKey(wtRoot)}`,
      repoKey: `git:${foldPathKey(sourceRoot)}/.git`,
      cwdRel: 'packages/sub',
      gitState: 'git' as const,
    };
    const wtLifecycle = {
      worktreePath: wtRoot,
      worktreeCwd: wtWs.cwd,
      cwdRel: 'packages/sub',
      sourceCheckoutRoot: sourceRoot,
    };

    // 1) review_loop 工作树：作者（write）挂工作树，写席拉起的轮内答疑隔离回 sourceCheckoutRoot + caseCwdRel
    const rl = store.startMultiMemberCase({
      requestId: 'req-w3-rl',
      caseId: 'case-w3-rl',
      instanceId: 'sc-w3',
      projectId: 'p1',
      projectRoot: sourceRoot,
      frozenCwd: wtWs.cwd,
      workspace: wtWs,
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: wtLifecycle,
      baseCommit: 'abc1234',
      runIdsByMember: { author: 'run-w3-author' },
      planInput: {
        template: 'review_loop',
        title: 'w3-rl',
        brief: 'w3-rl',
        maxRuns: 8,
        workspace: { mode: 'worktree', scope: ['packages/sub'] },
        members: [
          { id: 'author', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const authorReq = buildLaunchRequestForStoredRun({ store, runId: 'run-w3-author', peerInline: hub })!;
    assert.equal(normalizeWinPath(authorReq.cwd), normalizeWinPath(path.join(wtRoot, 'packages', 'sub')));
    assert.ok(authorReq.reuseWorktree, '作者写成员必须继续挂载工作树');

    const wsId = store.queryRunDetail('run-w3-author', 'internal_gather')!.workspaceId!;
    const inlineChild = store.reserveInlinePeerAsk({
      childRunId: 'run-w3-inline-adv',
      caseId: rl.caseId,
      segment: 1,
      parentRunId: 'run-w3-author',
      parentMemberId: 'author',
      instanceId: 'sc-w3',
      toMemberId: 'adv',
      toAdapter: 'agy-acp',
      workspaceId: wsId,
      question: 'check design',
      inlineSeq: 1,
      parentStage: 'implement',
    });
    const inlineReq = buildLaunchRequestForStoredRun({ store, runId: inlineChild.childRunId, peerInline: hub })!;
    assert.equal(normalizeWinPath(inlineReq.cwd), normalizeWinPath(path.join(sourceRoot, 'packages', 'sub')));
    assert.equal(inlineReq.cwdRel, 'packages/sub');
    assert.equal(inlineReq.worktree, undefined);
    assert.equal(inlineReq.reuseWorktree, undefined);
    assert.equal(inlineReq.expectedLockedCheckout, undefined);
    assert.equal(inlineReq.checkoutKey, `git:${foldPathKey(sourceRoot)}`);

    // finalizeRunDeliveryArtifacts 对已隔离只读 worktree Run：返回 reviewBasis:null 且保留 report.md 落盘
    const runsDir = path.join(dir, 'runs');
    const writtenPaths: string[] = [];
    const fin = await finalizeRunDeliveryArtifacts({
      store,
      runId: inlineChild.childRunId,
      access: 'read',
      outcome: { status: 'completed', reason: 'end_turn', reportText: 'adv report' },
      current: store.queryRunStatus(inlineChild.childRunId, 'internal_gather'),
      worktree: undefined,
      runsDir,
      artifactWriter: {
        writeReport: async (rid, txt) => {
          const p = path.join(runsDir, rid, 'report.md');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, txt, 'utf8');
          writtenPaths.push(p);
          return p;
        },
      },
      rawReport: 'adv report',
    });
    assert.equal(fin.reviewBasis, null, '已隔离的只读 worktree Run 绝不可误写 live ReviewBasis');
    assert.equal(writtenPaths.length, 1, '已隔离只读 Run 仍须保留 report.md 落盘');

    // 1b) P2-5：review_loop 冻结 ReviewBasis 交付后，被隔离至源仓的盲审 reviewer 仍能完整接收冻结 diff 正文
    const authorRunDir = path.join(runsDir, 'run-w3-author');
    fs.mkdirSync(authorRunDir, { recursive: true });
    const frozenFilesPath = path.join(authorRunDir, 'files.json');
    const frozenDiffPath = path.join(authorRunDir, 'diff.patch');
    fs.writeFileSync(
      frozenFilesPath,
      JSON.stringify({
        changed: ['packages/sub/demo.ts'],
        added: [],
        deleted: [],
        outOfScope: [],
        addedFiles: [],
      }),
      'utf8',
    );
    fs.writeFileSync(
      frozenDiffPath,
      'diff --git a/packages/sub/demo.ts b/packages/sub/demo.ts\n--- a/packages/sub/demo.ts\n+++ b/packages/sub/demo.ts\n@@ -1 +1 @@\n-old\n+FROZEN_WORKTREE_DIFF_TOKEN\n',
      'utf8',
    );
    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-w3-author',
      instanceId: 'sc-w3',
      status: 'completed',
      reason: 'completed',
      delivery: {
        effective: true,
        payload: {
          summary: 'author frozen delivery',
          reviewBasis: {
            kind: 'frozen',
            filesPath: frozenFilesPath,
            diffPath: frozenDiffPath,
            hasChanges: true,
            changedCount: 1,
            addedCount: 0,
            deletedCount: 0,
          },
        },
      },
      planAdvance: ({ deliveryPostId }) => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          setCurrentQ: true,
          independentReview: true,
          triggerPost: { kind: 'question', payload: { kind: 'solicit', independentReview: true } },
          runs: [
            {
              runId: 'run-w3-rev-frozen',
              memberId: 'rev',
              adapter: 'agy-acp',
              purpose: 'review',
              access: 'read',
              workspaceId: wsId,
              turnContext: { stage: 'review', deliveryPostId: deliveryPostId ?? undefined },
            },
          ],
        },
      }),
    });
    const revFrozenReq = buildLaunchRequestForStoredRun({ store, runId: 'run-w3-rev-frozen', peerInline: hub })!;
    assert.equal(normalizeWinPath(revFrozenReq.cwd), normalizeWinPath(path.join(sourceRoot, 'packages', 'sub')));
    assert.equal(revFrozenReq.reuseWorktree, undefined, 'review_loop 盲审 reviewer 必须隔离回源仓');
    const rlPlan = compileCasePlan({
      template: 'review_loop',
      title: 'w3-rl',
      brief: 'w3-rl',
      maxRuns: 8,
      workspace: { mode: 'worktree', scope: ['packages/sub'] },
      members: [
        { id: 'author', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    const revFrozenPrompt = buildMultiMemberPromptBundle({
      store,
      caseId: rl.caseId,
      segment: 1,
      runId: 'run-w3-rev-frozen',
      memberId: 'rev',
      brief: rlPlan.brief,
      plan: rlPlan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(
      revFrozenPrompt.rawPrompt.includes('FROZEN_WORKTREE_DIFF_TOKEN'),
      '目录隔离不得破坏 review_loop 冻结 ReviewBasis diff 注入',
    );

    // 2) 单发 implement 以 workspaceMode='worktree' 建树后恢复只读评审 -> 同样隔离回 sourceCheckoutRoot（P1-5 漏判回归）
    const wtSingleRoot = path.join(dir, 'wt-single');
    fs.mkdirSync(path.join(wtSingleRoot, 'packages', 'sub'), { recursive: true });
    const wtSingleWs = {
      cwd: normalizeWinPath(path.join(wtSingleRoot, 'packages', 'sub')),
      checkoutRoot: wtSingleRoot,
      checkoutKey: `git:${foldPathKey(wtSingleRoot)}`,
      repoKey: `git:${foldPathKey(sourceRoot)}/.git`,
      cwdRel: 'packages/sub',
      gitState: 'git' as const,
    };
    const wtSingleLifecycle = {
      worktreePath: wtSingleRoot,
      worktreeCwd: wtSingleWs.cwd,
      cwdRel: 'packages/sub',
      sourceCheckoutRoot: sourceRoot,
    };
    store.startCase({
      requestId: 'req-w3-single',
      canonicalIntent: JSON.stringify({ k: 'w3-single' }),
      caseId: 'case-w3-single',
      runId: 'run-w3-single-1',
      instanceId: 'sc-w3',
      title: 'single-wt',
      brief: 'single-wt',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      projectId: 'p1',
      projectRoot: sourceRoot,
      frozenCwd: wtSingleWs.cwd,
      workspace: wtSingleWs,
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: wtSingleLifecycle,
      baseCommit: 'abc1234',
      inputPayload: { workspaceMode: 'worktree' },
    });
    store.commitRunSettlementAndAdvance({
      runId: 'run-w3-single-1',
      instanceId: 'sc-w3',
      status: 'blocked',
      reason: 'need_review',
    });
    const singleWsId = store.queryRunDetail('run-w3-single-1', 'internal_gather')!.workspaceId;
    const resSingle = store.resumeCase({
      caseId: 'case-w3-single',
      requestId: 'req-w3-single-rev',
      expectedRevision: 2,
      next: 'review',
      extraRuns: 1,
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-w3',
        kind: 'resume',
        stage: 'review',
        runs: [
          {
            runId: 'run-w3-single-rev',
            memberId: 'worker',
            adapter: 'agy-acp',
            purpose: 'review',
            access: 'read',
            workspaceId: singleWsId,
            turnContext: { stage: 'review' },
          },
        ],
      }),
    });
    assert.equal(resSingle.runIds?.[0], 'run-w3-single-rev');
    const singleRevReq = buildLaunchRequestForStoredRun({ store, runId: 'run-w3-single-rev', peerInline: hub })!;
    assert.equal(normalizeWinPath(singleRevReq.cwd), normalizeWinPath(path.join(sourceRoot, 'packages', 'sub')));
    assert.equal(singleRevReq.reuseWorktree, undefined, '单发 worktree 恢复的只读评审必须隔离回源仓');

    // 2b) P1-3：旧版 members 风格 single+worktree（无 config.workspaceMode 与首轮 input.workspaceMode，仅 control(start).canonicalIntent 含 workspaceMode:'worktree'）
    const wtLegacyRoot = path.join(dir, 'wt-legacy-single');
    fs.mkdirSync(path.join(wtLegacyRoot, 'packages', 'sub'), { recursive: true });
    const wtLegacyWs = {
      cwd: normalizeWinPath(path.join(wtLegacyRoot, 'packages', 'sub')),
      checkoutRoot: wtLegacyRoot,
      checkoutKey: `git:${foldPathKey(wtLegacyRoot)}`,
      repoKey: `git:${foldPathKey(sourceRoot)}/.git`,
      cwdRel: 'packages/sub',
      gitState: 'git' as const,
    };
    store.startCase({
      requestId: 'req-w3-legacy-single',
      canonicalIntent: JSON.stringify({ template: 'single', workspaceMode: 'worktree', members: [{ id: 'worker' }] }),
      caseId: 'case-w3-legacy-single',
      runId: 'run-w3-legacy-1',
      instanceId: 'sc-w3',
      title: 'legacy-single-wt',
      brief: 'legacy-single-wt',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      projectId: 'p1',
      projectRoot: sourceRoot,
      frozenCwd: wtLegacyWs.cwd,
      workspace: wtLegacyWs,
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: {
        worktreePath: wtLegacyRoot,
        worktreeCwd: wtLegacyWs.cwd,
        cwdRel: 'packages/sub',
        sourceCheckoutRoot: sourceRoot,
      },
      baseCommit: 'abc1234',
      inputPayload: {},
    });
    store.commitRunSettlementAndAdvance({
      runId: 'run-w3-legacy-1',
      instanceId: 'sc-w3',
      status: 'blocked',
      reason: 'need_review',
    });
    const legacyWsId = store.queryRunDetail('run-w3-legacy-1', 'internal_gather')!.workspaceId;
    store.resumeCase({
      caseId: 'case-w3-legacy-single',
      requestId: 'req-w3-legacy-rev',
      expectedRevision: 2,
      next: 'review',
      extraRuns: 1,
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-w3',
        kind: 'resume',
        stage: 'review',
        runs: [
          {
            runId: 'run-w3-legacy-rev',
            memberId: 'worker',
            adapter: 'agy-acp',
            purpose: 'review',
            access: 'read',
            workspaceId: legacyWsId,
            turnContext: { stage: 'review' },
          },
        ],
      }),
    });
    const legacyRevReq = buildLaunchRequestForStoredRun({ store, runId: 'run-w3-legacy-rev', peerInline: hub })!;
    assert.equal(normalizeWinPath(legacyRevReq.cwd), normalizeWinPath(path.join(sourceRoot, 'packages', 'sub')));
    assert.equal(legacyRevReq.reuseWorktree, undefined, '旧版仅记录在 control(start) canonicalIntent 的 single worktree 也须隔离回源仓');

    // 3) 显式 reuse 已有工作树 + 带 scope 的独立只读 consult -> 必须保留复用工作树挂载（P1-5 误判回归）
    const reuseConsult = store.startMultiMemberCase({
      requestId: 'req-w3-reuse',
      caseId: 'case-w3-reuse',
      instanceId: 'sc-w3',
      projectId: 'p1',
      projectRoot: sourceRoot,
      frozenCwd: wtWs.cwd,
      workspace: wtWs,
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: wtLifecycle,
      baseCommit: 'abc1234',
      runIdsByMember: { r1: 'run-w3-reuse-r1' },
      planInput: {
        template: 'consult',
        title: 'reuse-consult',
        brief: 'inspect uncommitted wt changes',
        maxRuns: 4,
        independentReview: true,
        workspace: { mode: 'reuse', workspaceId: wsId, scope: ['packages/sub'] },
        members: [{ id: 'r1', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' }],
      },
    });
    const reuseReq = buildLaunchRequestForStoredRun({
      store,
      runId: reuseConsult.runIds[0]!,
      peerInline: hub,
    })!;
    assert.equal(normalizeWinPath(reuseReq.cwd), normalizeWinPath(path.join(wtRoot, 'packages', 'sub')));
    assert.ok(reuseReq.reuseWorktree, '显式 reuse 带 scope 的独立只读 consult 不得被误切回源仓');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4：ask_reply 瘦身、数字 refs 展开与盲审屏蔽、full/delta ask_human 指引矩阵', async () => {
  const dir = makeTempDir('ovsr-w4-prompt-');
  const runsDir = path.join(dir, 'runs');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const ws = makeWs(dir);
    const visibleReportPath = path.join(runsDir, 'run-pub-r1', 'report.md');
    const secretReportPath = path.join(runsDir, 'run-blind-r1', 'report.md');
    fs.mkdirSync(path.dirname(visibleReportPath), { recursive: true });
    fs.mkdirSync(path.dirname(secretReportPath), { recursive: true });
    fs.writeFileSync(visibleReportPath, 'VISIBLE_POST_BODY_TOKEN', 'utf8');
    fs.writeFileSync(secretReportPath, 'TOP_SECRET_BLIND_BODY_TOKEN', 'utf8');

    const imgFile = path.join(dir, 'diagram.png');
    fs.writeFileSync(imgFile, 'png', 'utf8');

    const planInput = {
      template: 'review_loop' as const,
      title: '单行协作主题\n第二行',
      brief: 'PARENT_FULL_BRIEF_DO_NOT_COPY_TO_ASK_REPLY',
      maxRuns: 10,
      imagePaths: [imgFile],
      sourceRunId: 'run-upstream-parent',
      sourceMode: 'default' as const,
      members: [
        { id: 'm1', role: 'author' as const, access: 'write' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const, canAsk: ['adv'] },
        { id: 'adv', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
        { id: 'rev1', role: 'reviewer' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
        { id: 'rev2', role: 'reviewer' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
      ],
    };
    const started = store.startMultiMemberCase({
      requestId: 'req-w4-1',
      caseId: 'case-w4-1',
      instanceId: 'sc-w4',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      runIdsByMember: { m1: 'run-w4-m1' },
      planInput,
    });
    const plan = compileCasePlan(planInput);

    const settledAuthor = store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-w4-m1',
      instanceId: 'sc-w4',
      status: 'completed',
      reason: 'completed',
      delivery: { effective: true, payload: { summary: 'author delivery', reportPath: visibleReportPath } },
      planAdvance: () => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          setCurrentQ: true,
          independentReview: true,
          triggerPost: { kind: 'question', payload: { kind: 'solicit', independentReview: true } },
          runs: [
            { runId: 'run-w4-rev1', memberId: 'rev1', adapter: 'agy-acp', purpose: 'review', access: 'read', turnContext: { stage: 'review' } },
            { runId: 'run-w4-rev2', memberId: 'rev2', adapter: 'agy-acp', purpose: 'review', access: 'read', turnContext: { stage: 'review' } },
          ],
        },
      }),
    });
    const pubDeliveryPostId = settledAuthor.deliveryPostId!;
    const settledRev1 = store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-w4-rev1',
      instanceId: 'sc-w4',
      status: 'completed',
      reason: 'completed',
      reply: { refPostId: settledAuthor.currentQ, payload: { summary: 'secret blind', reportPath: secretReportPath } },
    });
    const hiddenReplyPostId = settledRev1.replyPostId!;

    // 盲审 full 与 delta 续聊均含 ask_human 指引
    const blindRevBundle = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-w4-rev2',
      memberId: 'rev2',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(blindRevBundle.rawPrompt.includes('"action":"ask_human"'));
    assert.equal(blindRevBundle.rawPrompt.includes('ovsr-peer/ask_peer'), false);

    const deltaBundle = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-w4-m1',
      memberId: 'm1',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: ['adv'],
      contextMode: 'delta',
      resumedFromRunId: 'run-w4-m1',
    });
    assert.ok(deltaBundle.rawPrompt.includes('"action":"ask_human"'), 'delta 模式最终 rawPrompt 必须携带 ask_human 指引');

    const askChild = store.reserveCaseRuns({
      caseId: started.caseId,
      segment: 1,
      instanceId: 'sc-w4',
      kind: 'resume',
      stage: 'implement',
      runs: [
        {
          runId: 'run-w4-ask-endturn',
          memberId: 'adv',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            question: '请核对交付逻辑',
            refs: [`#${pubDeliveryPostId}`, `${hiddenReplyPostId}`, 'src/index.ts'],
            turnContext: { stage: 'implement', via: 'ask_reply' },
          },
        },
        {
          runId: 'run-w4-ask-inline',
          memberId: 'adv',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          inputPayload: {
            inlinePeerAsk: true,
            question: '轮内速答',
            refs: [`#${pubDeliveryPostId}`, `${hiddenReplyPostId}`, 'src/index.ts'],
            turnContext: { stage: 'implement', via: 'ask_reply' },
          },
        },
      ],
    });
    assert.equal(askChild.ok, true);

    const endTurnAskBundle = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-w4-ask-endturn',
      memberId: 'adv',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    // W4：ask_reply 默认注入有界中性 brief 背景，但严禁泄露图片、跨案来源、未公开盲卷或开启深度 2
    assert.ok(endTurnAskBundle.rawPrompt.includes('[委托简报]'));
    assert.ok(endTurnAskBundle.rawPrompt.includes('PARENT_FULL_BRIEF_DO_NOT_COPY_TO_ASK_REPLY'));
    assert.equal(endTurnAskBundle.imagePaths, undefined);
    assert.equal(endTurnAskBundle.images, undefined);
    assert.equal(endTurnAskBundle.skipCaseSourceRun, true);
    assert.ok(endTurnAskBundle.rawPrompt.includes('单行协作主题 第二行'));
    assert.ok(endTurnAskBundle.rawPrompt.includes('VISIBLE_POST_BODY_TOKEN'));
    assert.equal(endTurnAskBundle.rawPrompt.includes('TOP_SECRET_BLIND_BODY_TOKEN'), false);
    assert.ok(endTurnAskBundle.rawPrompt.includes('- src/index.ts'));
    assert.ok(endTurnAskBundle.rawPrompt.includes('"action":"ask_human"'));

    const inlineAskBundle = buildMultiMemberPromptBundle({
      store,
      caseId: started.caseId,
      segment: 1,
      runId: 'run-w4-ask-inline',
      memberId: 'adv',
      brief: plan.brief,
      plan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.equal(inlineAskBundle.rawPrompt.includes('"action":"ask_human"'), false, '轮内子 Run 严禁下发 ask_human 指引');
    assert.ok(inlineAskBundle.rawPrompt.includes('VISIBLE_POST_BODY_TOKEN'));
    assert.equal(inlineAskBundle.rawPrompt.includes('TOP_SECRET_BLIND_BODY_TOKEN'), false);

    // P2-2 & P2-3：初始盲审 consult 公开齐卷广播后，open continue 中的 ask_reply（回合末 + 轮内）不误判盲审，且 gather 展开 replyPostIds 保留 handover 答卷并按帖去重
    const directReport = path.join(runsDir, 'run-c-direct', 'report.md');
    const handoverReport = path.join(runsDir, 'run-c-handover', 'report.md');
    fs.mkdirSync(path.dirname(directReport), { recursive: true });
    fs.mkdirSync(path.dirname(handoverReport), { recursive: true });
    fs.writeFileSync(directReport, 'GATHER_DIRECT_REPLY_TOKEN', 'utf8');
    fs.writeFileSync(handoverReport, 'GATHER_HANDOVER_REPLY_TOKEN', 'utf8');

    const consultPlanInput = {
      template: 'consult' as const,
      title: '盲后公开咨询主题',
      brief: 'CONSULT_BRIEF_OMIT',
      maxRuns: 10,
      independentReview: true,
      members: [
        { id: 'c1', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const, canAsk: ['c2'] },
        { id: 'c2', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
      ],
    };
    const cStarted = store.startMultiMemberCase({
      requestId: 'req-w4-consult',
      caseId: 'case-w4-consult',
      instanceId: 'sc-w4',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      runIdsByMember: { c1: 'run-c-1', c2: 'run-c-2' },
      planInput: consultPlanInput,
    });
    const consultPlan = compileCasePlan(consultPlanInput);
    const c1Settled = store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-c-1',
      instanceId: 'sc-w4',
      status: 'completed',
      reason: 'completed',
      reply: { refPostId: cStarted.solicitPostId!, payload: { summary: 'direct', reportPath: directReport } },
    });
    const directId = c1Settled.replyPostId!;
    const c2Settled = store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-c-2',
      instanceId: 'sc-w4',
      status: 'completed',
      reason: 'completed',
      reply: { refPostId: directId, payload: { summary: 'handover', reportPath: handoverReport } },
      planAdvance: ({ replyPostId }) => ({
        broadcast: {
          kind: 'gather',
          refPostId: cStarted.solicitPostId!,
          payload: {
            kind: 'gather',
            replyPostIds: [directId, replyPostId!],
          },
        },
        reserve: {
          kind: 'turn',
          stage: 'consult',
          runs: [
            {
              runId: 'run-c-parent',
              memberId: 'c1',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              inputPayload: { resumeKind: 'continue', turnContext: { stage: 'consult' } },
            },
            {
              runId: 'run-c-ask-end',
              memberId: 'c2',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              inputPayload: {
                question: '对照汇总结论',
                refs: [`#${directId}`],
                turnContext: { stage: 'consult', via: 'ask_reply' },
              },
            },
          ],
        },
      }),
    });
    const gatherPostId = c2Settled.broadcastPostId!;
    assert.ok(gatherPostId > 0);

    const endConsultBundle = buildMultiMemberPromptBundle({
      store,
      caseId: cStarted.caseId,
      segment: 1,
      runId: 'run-c-ask-end',
      memberId: 'c2',
      brief: consultPlan.brief,
      plan: consultPlan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(endConsultBundle.rawPrompt.includes('盲后公开咨询主题'), '广播公开后回合末 ask_reply 绝不可被误判为盲审');
    assert.ok(endConsultBundle.rawPrompt.includes('GATHER_DIRECT_REPLY_TOKEN'));

    store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-c-ask-end',
      instanceId: 'sc-w4',
      status: 'completed',
      reason: 'completed',
    });

    const inlineConsultAsk = store.reserveInlinePeerAsk({
      childRunId: 'run-c-ask-inline',
      caseId: cStarted.caseId,
      segment: 1,
      parentRunId: 'run-c-parent',
      parentMemberId: 'c1',
      instanceId: 'sc-w4',
      toMemberId: 'c2',
      toAdapter: 'agy-acp',
      workspaceId: null,
      question: '轮内展开汇总与去重',
      refs: [`#${gatherPostId}`, `#${directId}`],
      inlineSeq: 1,
      parentStage: 'consult',
    });

    const inlineConsultBundle = buildMultiMemberPromptBundle({
      store,
      caseId: cStarted.caseId,
      segment: 1,
      runId: inlineConsultAsk.childRunId,
      memberId: 'c2',
      brief: consultPlan.brief,
      plan: consultPlan,
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(inlineConsultBundle.rawPrompt.includes('盲后公开咨询主题'), '广播公开后轮内 ask_reply 绝不可被误判为盲审');
    assert.ok(inlineConsultBundle.rawPrompt.includes('GATHER_HANDOVER_REPLY_TOKEN'), 'gather 须按 replyPostIds 展开 handover 答卷');
    const directMatches = inlineConsultBundle.rawPrompt.match(/GATHER_DIRECT_REPLY_TOKEN/g) ?? [];
    assert.equal(directMatches.length, 1, 'gather 展开与直接数字引用命中同一帖时必须去重仅注入一次');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
