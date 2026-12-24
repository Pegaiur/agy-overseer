// 真实 Git 工作树 Case Engine 系统测试：
// 覆盖下游 2af77b74 点名的两个独立兼容用例（1v2 4次预算返工 & reviewer+write 交棒）、consult+reuse+rework、
// worktree 稳定 runId/建树失败/跨 pause+close 保护，以及 sourceMode=changes 上下文贯通。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, resolveUnifiedContext, wrapSourceContextSections } from '../../src/adapters/source-context.mjs';
import { createWorktreeManager, resolveGitExe } from '../../src/adapters/worktrees.mjs';
import { resolveSpawnSpec } from '../../src/platform/discovery.mjs';
import { ERROR_CODES } from '../../src/shared/contract.mjs';
import { assertBlindPendingHidden, rejectsContractError } from '../support/asserts.mjs';
import { waitFor, withTempDir } from '../support/env.mjs';
import { createFakeDriver } from '../support/fakes/driver.mjs';
import { createGate } from '../support/gate.mjs';
import { createEngineHarness } from '../support/harness/engine.mjs';
import { createStoreHarness } from '../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function createTempGitRepo(t) {
  let gitExe = null;
  try {
    gitExe = resolveGitExe();
  } catch {}
  if (!gitExe) {
    t.skip('当前环境未检测到 git');
    return null;
  }
  const repoDir = withTempDir(t, 'ovsr-sys-repo-');
  const git = (args) => {
    const spec = resolveSpawnSpec(gitExe, args);
    return execFileSync(spec.exe, spec.args, {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
  };
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const v = 0;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return repoDir;
}

test('review_loop 1v2 6次预算自主闭环：I1(W) → V1(scope裁剪) → R1/R2 独立盲审（齐卷前屏蔽）→ I2 重挂原树 W → V2 → R2 批准 @blind', async (t) => {
  const repoDir = createTempGitRepo(t);
  if (!repoDir) return;
  const wtBaseDir = withTempDir(t, 'ovsr-sys-wt-rl-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-1', autoRecover: true });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: storeHarness.runsDir });

  let capturedW = null;
  let i2AttachSeen = null;
  let i2PromptSeen = '';
  const r2Gate = createGate();
  let r1Prompt = '';
  let r2Prompt = '';
  let r1Settled = false;
  let r1Calls = 0;
  let r2Calls = 0;

  const h = createEngineHarness(t, {
    storeHarness,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (spec.memberId === 'author' && spec.input?.phase === 'implement') {
            capturedW = wtPath;
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
            fs.writeFileSync(path.join(wtPath, 'src', 'uncommitted.mjs'), 'export const keepMe = true;\n', 'utf8');
            fs.writeFileSync(path.join(wtPath, 'README.md'), '# OUT_OF_SCOPE_SECRET\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'AUTHOR_PRIVATE_REPORT_SECRET_V1' });
            return;
          }
          if (spec.memberId === 'author' && spec.input?.phase === 'rework') {
            i2AttachSeen = spec.workspaceAttach;
            i2PromptSeen = spec.rawPrompt;
            assert.equal(wtPath.toLowerCase(), capturedW.toLowerCase());
            assert.equal(fs.existsSync(path.join(wtPath, 'src', 'uncommitted.mjs')), true);
            assert.equal(fs.readFileSync(path.join(wtPath, 'src', 'uncommitted.mjs'), 'utf8'), 'export const keepMe = true;\n');
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({
              status: 'completed',
              reportText: '返工完成，交付 V2\n\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
            });
            return;
          }
          if (spec.memberId === 'r1') {
            r1Calls += 1;
            if (r1Calls === 1) {
              r1Prompt = spec.rawPrompt;
              finish({
                status: 'completed',
                reportText: 'BLIND_R1_SECRET_FINDING: 需要修改 src/app.mjs 为 v = 2\n\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
              });
              r1Settled = true;
              return;
            }
            finish({
              status: 'completed',
              reportText: 'V2 复审通过\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
            });
            return;
          }
          if (spec.memberId === 'r2') {
            r2Calls += 1;
            if (r2Calls === 1) {
              r2Prompt = spec.rawPrompt;
              await r2Gate.hold();
              finish({
                status: 'completed',
                reportText: 'BLIND_R2_SECRET_FINDING: 建议同步检查边界条件，需要修改\n\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
              });
              return;
            }
            finish({
              status: 'completed',
              reportText: 'V2 复审通过\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
            });
            return;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  t.after(() => {
    r2Gate.release();
  });

  const startRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rl-real-1',
      template: 'review_loop',
      brief: '实现并盲审 src/app.mjs 升级',
      projectPath: repoDir,
      workspace: { mode: 'worktree', scope: ['src'] },
      maxRuns: 6,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  const caseId = startRes.receipt.caseId;

  await waitFor(() => {
    const c = h.store.getCase(caseId, { viewer: 'external' });
    return r1Settled && c.runs.some((r) => r.memberId === 'r1' && r.status === 'completed');
  }, { label: 'r1 completed while r2 running' });

  const midCase = h.store.getCase(caseId, { viewer: 'external' });
  assert.equal(midCase.blindReviewPending, true);
  const r1RunView = h.store.getRun(midCase.runs.find((r) => r.memberId === 'r1').id, { viewer: 'external' });
  assert.equal(r1RunView.blindPending, true);
  assert.equal(r1RunView.preview, null);
  assert.equal(r1RunView.reportPreview, null);
  const r1ListHit = h.store.listRuns({ caseId, viewer: 'external' }).runs.find((r) => r.memberId === 'r1');
  assert.equal(r1ListHit.blindPending, true);
  assert.equal(r1ListHit.preview, null);
  const r1ReplyPost = midCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
  assertBlindPendingHidden(r1ReplyPost, ['BLIND_R1_SECRET_FINDING'], '未齐卷 R1 reply');
  const r1Art = h.store.readArtifact({ runId: r1RunView.id, kind: 'report', viewer: 'external' });
  assert.equal(r1Art.blindPending, true);
  assert.equal(r1Art.content, null);
  const r1PostArt = h.store.readArtifact({ postId: r1ReplyPost.id, kind: 'report', viewer: 'external' });
  assert.equal(r1PostArt.blindPending, true);
  assert.equal(r1PostArt.content, null);

  assert.ok(r1Prompt.includes('src/app.mjs'));
  assert.ok(r1Prompt.includes('src/uncommitted.mjs'));
  assert.equal(r1Prompt.includes('OUT_OF_SCOPE_SECRET'), false);
  assert.equal(r1Prompt.includes('AUTHOR_PRIVATE_REPORT_SECRET_V1'), false);
  assert.ok(r1Prompt.includes('README.md'));
  assert.equal(r2Prompt.includes('BLIND_R1_SECRET_FINDING'), false);

  const v1Post = midCase.posts.find((p) => p.kind === 'delivery');
  const filesJson = JSON.parse(fs.readFileSync(v1Post.payload.filesPath, 'utf8'));
  assert.deepEqual(filesJson.changed, ['src/app.mjs']);
  assert.deepEqual(filesJson.added, ['src/uncommitted.mjs']);
  assert.deepEqual(filesJson.outOfScope, ['README.md']);

  r2Gate.release();
  await h.assertIdle({ timeoutMs: 8_000 });

  const finalCase = h.store.getCase(caseId, { viewer: 'external' });
  assert.equal(finalCase.state, 'waiting');
  assert.equal(finalCase.reason, 'review_approved');
  assert.equal(finalCase.segment, 1);
  assert.equal(finalCase.blindReviewPending, false);
  assert.ok(i2AttachSeen);
  assert.equal(i2AttachSeen.worktreePath.toLowerCase(), capturedW.toLowerCase());
  assert.ok(i2PromptSeen.includes('BLIND_R1_SECRET_FINDING'));
  assert.ok(i2PromptSeen.includes('BLIND_R2_SECRET_FINDING'));

  const deliveries = finalCase.posts.filter((p) => p.kind === 'delivery');
  assert.equal(deliveries.length, 2);
  assert.equal(finalCase.currentV, deliveries[1].id);
  const v2Diff = fs.readFileSync(deliveries[1].payload.diffPath, 'utf8');
  assert.ok(v2Diff.includes('export const v = 2;'));
  assert.equal(v2Diff.includes('OUT_OF_SCOPE_SECRET'), false);
  assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'app.mjs'), 'utf8'), 'export const v = 0;\n');
  const r1ArtAfter = h.store.readArtifact({ runId: r1RunView.id, kind: 'report', viewer: 'external' });
  assert.equal(r1ArtAfter.blindPending, false);
  assert.ok(r1ArtAfter.content.includes('BLIND_R1_SECRET_FINDING'));
});

test('review_loop 同工作树双写者接力 + 盲审（author+write 交棒）保留未提交接力文件', async (t) => {
  const repoDir = createTempGitRepo(t);
  if (!repoDir) return;
  const wtBaseDir = withTempDir(t, 'ovsr-sys-wt-ho-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-1', autoRecover: true });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: storeHarness.runsDir });
  let handoverAttach = null;
  let handoverBatonContent = null;

  const h = createEngineHarness(t, {
    storeHarness,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (spec.memberId === 'm1') {
            fs.writeFileSync(path.join(wtPath, 'src', 'baton.txt'), 'from-m1', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({
              status: 'completed',
              reportText: '交棒给 m2。\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"请接续收尾"}\n```',
            });
            return;
          }
          if (spec.input?.phase === 'handover') {
            handoverAttach = spec.workspaceAttach;
            handoverBatonContent = fs.readFileSync(path.join(wtPath, 'src', 'baton.txt'), 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'm2 接棒完成。' });
            return;
          }
          finish({ status: 'completed', reportText: '通过，无需修改。\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' });
        },
      }),
    ],
  });

  const hoRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-handover-wt-1',
      template: 'review_loop',
      brief: '同树交棒验证',
      projectPath: repoDir,
      workspace: { mode: 'worktree' },
      maxRuns: 4,
      members: [
        { id: 'm1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['m2'] },
        { id: 'm2', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const hoCase = h.store.getCase(hoRes.receipt.caseId);
  assert.ok(handoverAttach, `handoverAttach missing; case=${JSON.stringify({ state: hoCase.state, reason: hoCase.reason })}`);
  assert.equal(handoverBatonContent, 'from-m1', '交棒目标成员必须看到前序成员在同 worktree 写入的未提交文件');
  assert.ok(hoCase.posts.some((p) => p.kind === 'handover' && p.fromMember === 'm1'));
  const m2HandoverRun = hoCase.runs.find((r) => r.memberId === 'm2' && r.input?.phase === 'handover');
  assert.ok(m2HandoverRun, '应落账 m2 handover Run');
  assert.equal(m2HandoverRun.status, 'completed', 'm2 接棒 Run 必须成功完成');
  assert.equal(hoCase.reason, 'review_approved');
});

test('consult + reuse + rework：只读顾问转 writable_author_missing，写职责成员重挂原树产出 delivery', async (t) => {
  const repoDir = createTempGitRepo(t);
  if (!repoDir) return;
  const wtBaseDir = withTempDir(t, 'ovsr-sys-wt-reuse-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-1', autoRecover: true });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: storeHarness.runsDir });

  const h = createEngineHarness(t, {
    storeHarness,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (spec.input?.phase === 'rework') {
            assert.ok(spec.workspaceAttach?.worktreePath, 'rework 必须重挂原树并传 workspaceAttach');
            assert.notEqual(wtPath.toLowerCase(), repoDir.toLowerCase());
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 9;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'consult reuse rework 完成' });
            return;
          }
          finish({ status: 'completed', reportText: `consult opinion ${spec.memberId}` });
        },
      }),
    ],
  });

  const prepRo = await worktreeManager.prepareWorktree({ projectRoot: repoDir, cwd: repoDir, runId: 'ro-reuse-wt' });
  const roWs = h.store.bindWorkspace({
    checkoutRoot: prepRo.worktreePath,
    repoKey: prepRo.repoKey,
    kind: 'worktree',
    baseCommit: prepRo.baseline.commitRef,
    lifecycle: { ...prepRo.worktreeLifecycle, cwdRel: prepRo.cwdRel || '' },
    gitState: 'git',
  });
  const cRoRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p03-ro-rework',
      template: 'consult',
      brief: '只读顾问拒绝强改写者',
      projectPath: repoDir,
      workspace: { mode: 'reuse', workspaceId: roWs.id },
      members: [{ id: 'a1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const cRoWait = h.store.getCase(cRoRes.receipt.caseId);
  await rejectsContractError(
    () => h.resume({
      requestId: 'req-p03-ro-resume',
      caseId: cRoWait.id,
      expectedRevision: cRoWait.revision,
      next: 'rework',
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  const cRoAfter = h.store.getCase(cRoWait.id);
  assert.equal(cRoAfter.state, 'waiting');
  assert.equal(cRoAfter.segment, cRoWait.segment, '跨阶段无写者拒收不得递增 segment');
  assert.equal(cRoAfter.revision, cRoWait.revision, '跨阶段无写者拒收不得递增 revision');
  assert.equal(cRoAfter.runs.filter((r) => r.input?.phase === 'rework').length, 0);

  const prepWr = await worktreeManager.prepareWorktree({ projectRoot: repoDir, cwd: repoDir, runId: 'wr-reuse-wt' });
  const wrWs = h.store.bindWorkspace({
    checkoutRoot: prepWr.worktreePath,
    repoKey: prepWr.repoKey,
    kind: 'worktree',
    baseCommit: prepWr.baseline.commitRef,
    lifecycle: { ...prepWr.worktreeLifecycle, cwdRel: prepWr.cwdRel || '' },
    gitState: 'git',
  });
  const cWrRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p03-wr-rework',
      template: 'consult',
      brief: 'CONSULT_REUSE_WRITABLE',
      projectPath: repoDir,
      workspace: { mode: 'reuse', workspaceId: wrWs.id, scope: ['src'] },
      members: [
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'dev', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
      ],
    },
  });
  await h.assertIdle();
  const cWrWait = h.store.getCase(cWrRes.receipt.caseId);
  await h.resume({
    requestId: 'req-p03-wr-resume',
    caseId: cWrWait.id,
    expectedRevision: cWrWait.revision,
    next: 'rework',
  });
  await h.assertIdle();
  const cWrDone = h.store.getCase(cWrWait.id);
  assert.equal(cWrDone.state, 'waiting');
  assert.equal(cWrDone.reason, 'rework_completed');
  assert.ok(cWrDone.posts.some((p) => p.kind === 'delivery'));
  assert.equal(cWrDone.runs.find((r) => r.input?.phase === 'rework').memberId, 'dev');
});

test('dispatch(isolation=worktree) 稳定 runId、建树失败退款与异步建树跨 pause/close 保护 @race', async (t) => {
  const repoDir = createTempGitRepo(t);
  if (!repoDir) return;
  const wtBaseDir = withTempDir(t, 'ovsr-sys-wt-disp-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-1', autoRecover: true });
  const realWt = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: storeHarness.runsDir });

  let failNextPrepare = false;
  let blockPrepareGate = null;
  let createdWtPath = null;
  const wrappedWt = {
    ...realWt,
    async prepareWorktree(args) {
      if (failNextPrepare) {
        failNextPrepare = false;
        throw new Error('simulated_git_worktree_add_failed');
      }
      const prep = await realWt.prepareWorktree(args);
      if (blockPrepareGate) {
        createdWtPath = prep.worktreePath;
        await blockPrepareGate.hold();
      }
      return prep;
    },
  };

  const h = createEngineHarness(t, {
    storeHarness,
    worktreeManager: wrappedWt,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
          if (wtPath && spec.access === 'write') {
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 3;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
          }
          finish({ status: 'completed', reportText: 'wt single ok' });
        },
      }),
    ],
  });
  t.after(() => {
    blockPrepareGate?.release();
  });

  // 1) 首次回执、getRequest、重放 100% 含同一稳定 runId
  const wtOk = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p15-wt-ok',
      projectPath: repoDir,
      purpose: 'implement',
      isolation: 'worktree',
      prompt: 'worktree 稳定 runId 验证',
    },
  });
  assert.equal(typeof wtOk.receipt.runId, 'string');
  assert.equal(h.store.getRequest('req-p15-wt-ok').receipt.runId, wtOk.receipt.runId);
  const replayed = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p15-wt-ok',
      projectPath: repoDir,
      purpose: 'implement',
      isolation: 'worktree',
      prompt: 'worktree 稳定 runId 验证',
    },
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.receipt.runId, wtOk.receipt.runId);
  await h.assertIdle();
  assert.equal(h.store.getRun(wtOk.receipt.runId).status, 'completed');
  assert.ok(h.store.getRun(wtOk.receipt.runId).workspaceId);

  // 2) 事务外建树失败落 failed 并退回预算
  failNextPrepare = true;
  const wtFail = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p15-wt-fail',
      projectPath: repoDir,
      purpose: 'implement',
      isolation: 'worktree',
      prompt: '建树失败落 failed',
    },
  });
  assert.equal(h.store.getRequest('req-p15-wt-fail').receipt.runId, wtFail.receipt.runId);
  await h.assertIdle();
  assert.equal(h.store.getRun(wtFail.receipt.runId).status, 'failed');
  assert.equal(h.store.getCase(wtFail.receipt.caseId).remainingRuns, 1);

  // 3) 异步建树跨越 pause → close 不挂 owner_case_id，保留磁盘工作树，Run 落 cancelled_before_send
  blockPrepareGate = createGate();
  const wtRace = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p18-wt-seg',
      projectPath: repoDir,
      purpose: 'implement',
      isolation: 'worktree',
      prompt: '建树跨切段验证',
    },
  });
  await blockPrepareGate.entered;
  const midRace = h.store.getCase(wtRace.receipt.caseId);
  const p1 = await h.controlCase({
    input: { action: 'pause', requestId: 'req-p18-pause', caseId: midRace.id, expectedRevision: midRace.revision },
  });
  await h.controlCase({
    input: { action: 'close', requestId: 'req-p18-close', caseId: midRace.id, expectedRevision: p1.receipt.revision },
  });
  blockPrepareGate.release();
  await h.assertIdle();
  blockPrepareGate = null;

  assert.equal(h.store.getCase(midRace.id).workspaces.length, 0);
  assert.equal(fs.existsSync(createdWtPath), true);
  const cancelledRaceRun = h.store.getRun(wtRace.receipt.runId);
  assert.equal(cancelledRaceRun.status, 'cancelled');
  assert.equal(cancelledRaceRun.reason, 'cancelled_before_send');
  assert.equal(cancelledRaceRun.workspaceId, null);
});

test('dispatch(sourceRunId, sourceMode=changes) 贯通 resolveUnifiedContext 且不泄作者私密报告', async (t) => {
  const repoDir = createTempGitRepo(t);
  if (!repoDir) return;
  const wtBaseDir = withTempDir(t, 'ovsr-sys-wt-src-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-1', autoRecover: true });
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBaseDir, runsDir: storeHarness.runsDir });

  const h = createEngineHarness(t, {
    storeHarness,
    worktreeManager,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.rawPrompt.includes('SOURCE_RUN_PRODUCER')) {
            const wtPath = spec.workspaceAttach?.worktreePath || spec.workspace?.worktreePath;
            fs.writeFileSync(path.join(wtPath, 'src', 'app.mjs'), 'export const v = 42;\n', 'utf8');
            await ctx.record({ type: 'bound', binding: { worktree: wtPath, baselineCommit: spec.workspaceAttach.baselineCommit } });
            finish({ status: 'completed', reportText: 'PRIVATE_PRODUCER_REPORT_SHOULD_HIDE' });
            return;
          }
          assert.equal(spec.input?.sourceMode, 'changes');
          assert.ok(spec.sourceRun);
          const resolved = await resolveUnifiedContext(spec, { adapter: 'agy-acp' });
          assert.equal(resolved.ok, true);
          assert.equal(resolved.mode, 'changes');
          const joined = resolved.sections.join('\n');
          assert.ok(joined.includes('export const v = 42;'));
          assert.equal(joined.includes('PRIVATE_PRODUCER_REPORT_SHOULD_HIDE'), false);
          finish({ status: 'completed', reportText: 'changes 盲审消费完成' });
        },
      }),
    ],
  });

  const prod = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p113-prod',
      projectPath: repoDir,
      purpose: 'implement',
      isolation: 'worktree',
      prompt: 'SOURCE_RUN_PRODUCER',
    },
  });
  await h.assertIdle();
  const cons = await h.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-p113-cons',
      projectPath: repoDir,
      purpose: 'review',
      profile: 'worker',
      sourceRunId: prod.receipt.runId,
      sourceMode: 'changes',
      prompt: 'SOURCE_RUN_CONSUMER',
    },
  });
  await h.assertIdle();
  assert.equal(h.store.getRun(cons.receipt.runId).status, 'completed');
});
