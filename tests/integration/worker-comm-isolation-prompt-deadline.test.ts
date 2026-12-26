// tests/integration/worker-comm-isolation-prompt-deadline.test.ts — Wave 3–5 worktree 只读隔离、ask_reply/ask_human 与 deadlineAt 对齐集成回归

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ContractError,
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
import { startCodexGptSession } from '../../packages/drivers/src/codex-gpt-session.ts';
import { buildLaunchRequestForStoredRun } from '../../packages/sidecar/src/case-engine-multi.ts';
import { buildMultiMemberPromptBundle } from '../../packages/sidecar/src/case-prompt.ts';
import { finalizeRunDeliveryArtifacts } from '../../packages/sidecar/src/dispatch-context.ts';
import { buildDriverStartContext } from '../../packages/sidecar/src/driver-start-context.ts';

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
    assert.equal(endTurnAskBundle.rawPrompt.includes('PARENT_FULL_BRIEF_DO_NOT_COPY_TO_ASK_REPLY'), false);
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
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 5：父/子 deadlineAt 单源对齐、<50ms 不越界、driver-start-context 透传与 codex-gpt 启动/确权全窗口截断', async () => {
  const dir = makeTempDir('ovsr-w5-deadline-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  let virtualNow = 1_000_000;
  const hub = new PeerInlineHub({
    instanceId: 'sc-w5',
    store,
    drivers: makeRegistry([makeStubDriver('agy-acp'), makeStubDriver('codex-gpt')]),
    launchChildRun: () => true,
    cancelChildRun: () => {},
    now: () => virtualNow,
  });
  hub.setEndpoint({ port: 12345, profile: 'next', mcpEntryPath: 'fake' });

  try {
    const ws = makeWs(dir);
    const started = store.startMultiMemberCase({
      requestId: 'req-w5-1',
      caseId: 'case-w5-1',
      instanceId: 'sc-w5',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      runIdsByMember: { m1: 'run-w5-parent' },
      planInput: {
        template: 'review_loop',
        title: 'w5-dl',
        brief: 'w5-dl',
        maxRuns: 8,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['gpt', 'adv'] },
          { id: 'gpt', role: 'advisor', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const parentReq = buildLaunchRequestForStoredRun({
      store,
      runId: 'run-w5-parent',
      peerInline: hub,
      now: () => virtualNow,
      runDeadlineMs: 20_000,
    })!;
    assert.equal(parentReq.deadlineAt, 1_020_000);
    assert.equal(hub.getParentDeadlineAt('run-w5-parent'), 1_020_000);

    // 剩余 20ms 时 PeerInlineHub 等待不得按旧 50ms 下界越界（保活句柄防 unref 定时器导致事件循环提前退出）
    virtualNow = 1_019_980;
    const token = hub.getParentTokenForTest('run-w5-parent')!;
    let timeoutMsg = '';
    const keepAlive = setTimeout(() => {}, 500);
    try {
      await hub.handlePeerAsk(
        { parentRunId: 'run-w5-parent', token, to: 'adv', question: 'tight deadline', timeoutMs: 5_000 },
        { isDraining: () => false },
      );
    } catch (err) {
      assert.ok(err instanceof ContractError && err.reason === 'PEER_TIMEOUT');
      timeoutMsg = err.message;
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(timeoutMsg.includes('20ms'), `剩余 20ms 绝不可向上钳制至 50ms，实际：${timeoutMsg}`);

    // 子 Run 为 codex-gpt（默认 7,200,000ms），但必须受父 Run deadlineAt(1_020_000) 封顶
    virtualNow = 1_015_000;
    const child = store.reserveInlinePeerAsk({
      childRunId: 'run-w5-child-gpt',
      caseId: started.caseId,
      segment: 1,
      parentRunId: 'run-w5-parent',
      parentMemberId: 'm1',
      instanceId: 'sc-w5',
      toMemberId: 'gpt',
      toAdapter: 'codex-gpt',
      workspaceId: null,
      question: 'quick check',
      inlineSeq: 2,
      parentStage: 'implement',
    });
    const childReq = buildLaunchRequestForStoredRun({
      store,
      runId: child.childRunId,
      peerInline: hub,
      now: () => virtualNow,
    })!;
    assert.equal(childReq.deadlineAt, 1_020_000);

    const startCtx = buildDriverStartContext({
      req: childReq,
      instanceId: 'sc-w5',
      store,
      enqueueRunOp: async (_id, op) => op(),
      assertEligible: () => {},
    });
    assert.equal(startCtx.deadlineAt, 1_020_000);

    let turnStartCalled = false;
    const makeFakeCodexSpawn = (hangTurnStart: boolean) => () => {
      const proc = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        killed: boolean;
        kill: () => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.pid = 88881;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        if (proc.exitCode === null) {
          proc.exitCode = 0;
          setImmediate(() => {
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          });
        }
        return true;
      };
      let buf = '';
      proc.stdin.on('finish', () => proc.kill());
      proc.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === 'initialize') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'thread/start') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-dl-1' } } })}\n`);
            } else if (msg.method === 'thread/read') {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-dl-1', turns: [] } } })}\n`);
            } else if (msg.method === 'turn/start') {
              turnStartCalled = true;
              if (!hangTurnStart) {
                proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } })}\n`);
              }
            } else if (msg.id !== undefined) {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
      return proc;
    };

    const expiredHandle = startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() - 10 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: true,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      spawnFn: makeFakeCodexSpawn(false) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    });
    const expiredOut = await expiredHandle.wait();
    assert.equal(expiredOut.status, 'blocked');
    assert.equal(expiredOut.reason, 'deadline_exceeded');
    assert.equal(expiredOut.preStartBlocked, true);
    assert.equal(turnStartCalled, false);

    const tStart = Date.now();
    const hangStartHandle = startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 120 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: true,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn(true) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    });
    const hangOut = await hangStartHandle.wait();
    const hangElapsed = Date.now() - tStart;
    assert.equal(turnStartCalled, true);
    assert.equal(hangOut.status, 'unknown');
    assert.equal(hangOut.reason, 'turn_start_failed');
    assert.ok(hangElapsed < 2_000, `turn/start 确权等待须受 context.deadlineAt 裁剪，实测 ${hangElapsed}ms`);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
