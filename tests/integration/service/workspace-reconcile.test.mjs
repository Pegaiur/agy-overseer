// Sidecar Service 软告警、项目活跃计数、子目录互斥、盲审脱敏、reconcile 单飞与脱敏日志集成测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES, parseInput } from '../../../src/shared/contract.mjs';
import { createSceneOpener } from '../../../src/sidecar/scene.mjs';
import { createService } from '../../../src/sidecar/service.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { makeActor } from '../../support/builders.mjs';
import { waitFor } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_1 = makeActor({ subject: 'app-root:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });
const BOARD_1 = makeActor({ subject: 'app-board:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });

test('1. active_case_overlap 活跃委托同根/双向父子根软告警（兄弟/waiting/worktree 豁免、重放省略 advisories）', async (t) => {
  let baseDir = '';
  let parentRoot = '';
  let childRoot = '';
  let siblingRoot = '';

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-advisory-',
    instanceId: 'inst-adv',
    initialProjects: (rootDir) => {
      baseDir = rootDir;
      parentRoot = path.join(rootDir, 'repo');
      childRoot = path.join(parentRoot, 'packages', 'sub');
      siblingRoot = path.join(rootDir, 'repo-2');
      for (const dir of [parentRoot, childRoot, siblingRoot]) fs.mkdirSync(dir, { recursive: true });
      return {
        parent: { projectId: 'parent', root: parentRoot },
        child: { projectId: 'child', root: childRoot },
        sibling: { projectId: 'sibling', root: siblingRoot },
      };
    },
    worktreeManager: {
      async prepareWorktree({ projectRoot, runId }) {
        const wtPath = path.join(baseDir, `wt-${runId}`);
        fs.mkdirSync(wtPath, { recursive: true });
        return {
          worktreePath: wtPath,
          execCwd: wtPath,
          cwdRel: '',
          checkoutRoot: projectRoot,
          baseline: { commitRef: 'a'.repeat(40), dirty: false },
        };
      },
    },
  });

  const makeCase = ({ reqId, projectId, root, state = 'running' }) => {
    const c = h.store.startCase({
      actor: ROOT_1,
      kind: 'case',
      input: parseInput('case', {
        action: 'start',
        requestId: reqId,
        projectId,
        template: 'consult',
        brief: reqId,
        members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      }),
      project: { projectId, root },
      instanceId: 'inst-adv',
      initialRuns: [],
    });
    if (state === 'waiting') {
      h.store.controlCase({
        actor: ROOT_1,
        input: { action: 'pause', requestId: `${reqId}-pause`, caseId: c.case.id, expectedRevision: c.case.revision, reason: 'paused' },
      });
    }
  };

  makeCase({ reqId: 'adv-sib', projectId: 'sibling', root: siblingRoot, state: 'running' });
  makeCase({ reqId: 'adv-wait', projectId: 'parent', root: parentRoot, state: 'waiting' });

  const clean = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'adv-d-clean', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'ok' },
  });
  assert.equal(clean.ok, true);
  assert.equal(Object.hasOwn(clean.data, 'advisories'), false);
  await h.assertIdle();

  makeCase({ reqId: 'adv-child-run', projectId: 'child', root: childRoot, state: 'running' });
  const hitParent = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'adv-d-hit', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'hit' },
  });
  assert.equal(hitParent.ok, true);
  assert.deepEqual(hitParent.data.advisories, [{ code: 'active_case_overlap', projectIds: ['child'] }]);

  const replayed = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'adv-d-hit', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'hit' },
  });
  assert.equal(replayed.ok, true);
  assert.equal(Object.hasOwn(replayed.data, 'advisories'), false);
  const reqRec = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'request', requestId: 'adv-d-hit' } });
  assert.equal(Object.hasOwn(reqRec.data, 'advisories'), false);

  const wtDisp = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'adv-d-wt', projectId: 'parent', profile: 'worker', isolation: 'worktree', prompt: 'wt' },
  });
  assert.equal(wtDisp.ok, true);
  assert.equal(Object.hasOwn(wtDisp.data, 'advisories'), false);
});

test('2. query(projects, includeActivity) 计数、故障显式透传与 open_board 跨对话首屏对齐', async (t) => {
  let parentRoot = '';
  let childRoot = '';
  const holdGpt = createGate();

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-proj-act-',
    instanceId: 'inst-pa',
    initialProjects: (rootDir) => {
      parentRoot = path.join(rootDir, 'repo');
      childRoot = path.join(parentRoot, 'sub');
      fs.mkdirSync(childRoot, { recursive: true });
      return {
        parent: { projectId: 'parent', root: parentRoot },
        child: { projectId: 'child', root: childRoot },
      };
    },
    adapters: {
      'codex-gpt': {
        onStart: async (_spec, _ctx, { finish }) => {
          await holdGpt.hold();
          finish({ status: 'cancelled', reason: 'cleanup' });
        },
      },
      'agy-acp': {},
    },
  });
  h.registerBeforeDispose(() => holdGpt.release());

  const actorA = makeActor({ subject: 'app-root:conv-pa-a', conversationId: 'conv-pa-a', projectIds: ['parent', 'child'] });
  const actorB = makeActor({ subject: 'app-root:conv-pa-b', conversationId: 'conv-pa-b', projectIds: ['parent', 'child'] });

  const activeRunRes = await h.call({
    actor: actorB,
    op: 'dispatch',
    input: { requestId: 'pa-run-1', projectId: 'parent', profile: 'gpt-expert', prompt: '异根活跃 Run' },
  });
  assert.equal(activeRunRes.ok, true);

  h.store.startCase({
    actor: actorB,
    kind: 'case',
    input: parseInput('case', {
      action: 'start',
      requestId: 'pa-case-run',
      projectId: 'child',
      template: 'consult',
      brief: 'active case',
      members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    }),
    project: { projectId: 'child', root: childRoot },
    instanceId: 'inst-pa',
    initialRuns: [],
  });
  const waitCase = h.store.startCase({
    actor: actorA,
    kind: 'case',
    input: parseInput('case', {
      action: 'start',
      requestId: 'pa-case-wait',
      projectId: 'child',
      template: 'consult',
      brief: 'waiting case',
      members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    }),
    project: { projectId: 'child', root: childRoot },
    instanceId: 'inst-pa',
    initialRuns: [],
  });
  h.store.controlCase({
    actor: actorA,
    input: { action: 'pause', requestId: 'pa-case-wait-p', caseId: waitCase.case.id, expectedRevision: 1, reason: 'ask_human' },
  });

  const actRes = await h.call({ actor: actorA, op: 'query', input: { view: 'projects', includeActivity: true } });
  assert.equal(actRes.ok, true);
  assert.equal(Number.isSafeInteger(actRes.data.asOf), true);
  const pParent = actRes.data.projects.find((p) => p.projectId === 'parent');
  const pChild = actRes.data.projects.find((p) => p.projectId === 'child');
  assert.equal(pParent.activeRunCount, 1);
  assert.equal(pParent.activeCaseCount, 1);
  assert.equal(pChild.activeCaseCount, 1);
  assert.equal(pChild.waitingCaseCount, 1);

  // 故障显式报错
  const brokenService = createService({
    store: { ...h.store, listWorkspaceHistory() { throw new Error('simulated sqlite busy'); } },
    caseEngine: h.caseEngine,
    driverRegistry: h.driverRegistry,
    projects: h.projects,
    instanceId: 'inst-pa',
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });
  const brokenRes = await brokenService.call({ actor: actorA, op: 'query', input: { view: 'projects', includeActivity: true } });
  assert.equal(brokenRes.ok, false);

  const boardRes = await h.call({ actor: actorA, op: 'open_board', input: {} });
  assert.equal(boardRes.ok, true);
  assert.equal(boardRes.data.activeRunCount, 1);
  assert.equal(boardRes.data.activeCaseCount, 2);
  assert.equal(boardRes.data.waitingCaseCount, 1);
  assert.equal(boardRes.data.activeCount, 3);
});

test('3. 同 Git 检出不同子目录 direct 写互斥返 BUSY，同号重放校验业务意图与冻结目录', async (t) => {
  let repoRoot = '';
  let subA = '';
  let subB = '';
  const holdAcp = createGate();

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-subdir-',
    instanceId: 'inst-fp1',
    initialProjects: (rootDir) => {
      repoRoot = path.join(rootDir, 'shared-repo');
      subA = path.join(repoRoot, 'a');
      subB = path.join(repoRoot, 'b');
      fs.mkdirSync(subA, { recursive: true });
      fs.mkdirSync(subB, { recursive: true });
      return { repo: { projectId: 'repo', root: repoRoot } };
    },
    fakeGitRepoRoot: (rootDir) => path.join(rootDir, 'shared-repo'),
    adapters: {
      'agy-acp': {
        onStart: async (_spec, _ctx, { finish, setStop }) => {
          setStop(() => holdAcp.release({ status: 'cancelled' }));
          finish(await holdAcp.hold());
        },
      },
      'codex-gpt': {},
    },
  });
  h.registerBeforeDispose(() => holdAcp.release({ status: 'cancelled' }));

  const dA = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-fp1-sub-a', projectPath: subA, purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
  });
  assert.equal(dA.ok, true);
  const caseA = h.store.getCase(dA.data.caseId);
  assert.equal(caseA.projectRoot.toLowerCase(), subA.toLowerCase());
  assert.equal(caseA.config.workspace.cwd.toLowerCase(), subA.toLowerCase());
  assert.equal(caseA.config.workspace.checkoutRoot.toLowerCase(), repoRoot.toLowerCase());
  assert.equal(caseA.config.workspace.cwdRel, 'a');
  assert.ok(caseA.config.workspace.checkoutKey.startsWith('git:'));

  const dB = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-fp1-sub-b', projectPath: subB, purpose: 'implement', isolation: 'direct', prompt: '写 sub/b' },
  });
  assert.equal(dB.ok, false);
  assert.equal(dB.error.code, ERROR_CODES.BUSY);

  const badIntent = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-fp1-sub-a', projectPath: subA, purpose: 'implement', isolation: 'direct', prompt: '改成不同意图' },
  });
  assert.equal(badIntent.ok, false);
  assert.equal(badIntent.error.code, ERROR_CODES.REQUEST_CONFLICT);

  const badTarget = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-fp1-sub-a', projectPath: subB, purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
  });
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.error.code, ERROR_CODES.REQUEST_CONFLICT);

  const okReplay = await h.call({
    actor: makeActor({ subject: 'other-client', conversationId: 'conv-other', projectIds: [] }),
    op: 'dispatch',
    input: { requestId: 'req-fp1-sub-a', purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
  });
  assert.equal(okReplay.ok, true);
  assert.equal(okReplay.data.runId, dA.data.runId);
});

test('4. 显式无效或歧义 projectId/projectPath 绝不跳过目录比对重放；blind case_detail 不泄漏排他键', async (t) => {
  let projA = '';
  let projB = '';

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-replay-guard-',
    instanceId: 'inst-fp3-svc',
    initialProjects: (rootDir) => {
      projA = path.join(rootDir, 'proj-a');
      projB = path.join(rootDir, 'proj-b');
      fs.mkdirSync(projA, { recursive: true });
      fs.mkdirSync(projB, { recursive: true });
      return {
        'proj-a': { projectId: 'proj-a', root: projA },
        'proj-b': { projectId: 'proj-b', root: projB },
      };
    },
  });

  const orig = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-p14-origin', projectId: 'proj-a', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
  });
  assert.equal(orig.ok, true);

  const badProjId = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-p14-origin', projectId: 'nonexistent-proj', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
  });
  assert.equal(badProjId.ok, false);
  assert.equal(badProjId.error.code, ERROR_CODES.NOT_FOUND);

  h.store.startCase({
    actor: ROOT_1,
    kind: 'dispatch',
    input: parseInput('dispatch', { requestId: 'req-p14-dup1', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'a' }),
    project: { projectId: 'dup-id', root: projA },
    instanceId: 'inst-fp3-svc',
  });
  h.store.startCase({
    actor: ROOT_1,
    kind: 'dispatch',
    input: parseInput('dispatch', { requestId: 'req-p14-dup2', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'b' }),
    project: { projectId: 'dup-id', root: projB },
    instanceId: 'inst-fp3-svc',
  });
  const ambProjId = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-p14-origin', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
  });
  assert.equal(ambProjId.ok, false);
  assert.equal(ambProjId.error.code, ERROR_CODES.WORKSPACE_AMBIGUOUS);

  const badProjPath = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-p14-origin', projectPath: path.join(h.rootDir, 'does-not-exist'), purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
  });
  assert.equal(badProjPath.ok, false);
  assert.equal(badProjPath.error.code, ERROR_CODES.INVALID_INPUT);

  const okOmitted = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-p14-origin', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
  });
  assert.equal(okOmitted.ok, true);
  assert.equal(okOmitted.data.runId, orig.data.runId);

  const blindCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-r2-svc-blind',
      template: 'review_loop',
      projectPath: projA,
      brief: '盲审脱敏',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'gpt-expert' },
        { id: 'r2', role: 'reviewer', profile: 'worker' },
      ],
    },
    project: { projectId: 'proj-a', root: projA },
    initialRuns: [],
  });
  const qBlind = h.store.posts.appendSolicit({
    caseId: blindCase.receipt.caseId,
    segment: 1,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true },
  });
  const rsv = h.store.reserveRuns({
    caseId: blindCase.receipt.caseId,
    triggerPostId: qBlind.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
  });
  h.store.applyRunEvent({
    runId: rsv.runs[0].id,
    instanceId: 'inst-fp3-svc',
    event: { type: 'bound', binding: { threadId: 'thr-svc-blind-hidden-007' } },
  });
  const cd = await h.call({
    actor: ROOT_1,
    op: 'query',
    input: { view: 'case_detail', caseId: blindCase.receipt.caseId, projection: 'full' },
  });
  const bd = await h.call({
    actor: BOARD_1,
    op: 'board_detail',
    input: { caseId: blindCase.receipt.caseId },
  });
  assert.equal(cd.ok, true);
  assert.equal(bd.ok, true);
  for (const res of [cd.data, bd.data]) {
    assertNoLeaks(res, ['thr-svc-blind-hidden-007'], '盲审详情');
    assert.equal(res.members[0].sessionKey, undefined);
    assert.equal(res.members[0].memoryKey, undefined);
  }
});

test('5. query(view=reconcile) 单飞去重、严格只读不改 SQLite 终态及前置条件校验', async (t) => {
  const reconcileCalls = [];
  const firstReconcileGate = createGate();
  const holdAcp = createGate();
  const recordErrors = [];

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-reconcile-',
    instanceId: 'inst-rec-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          if (spec.prompt === '无线程失败' || spec.input?.prompt === '无线程失败') {
            finish({ status: 'failed', reason: 'connect_failed' });
            return;
          }
          try {
            await ctx.record({ type: 'bound', binding: { threadId: 'thread-rec-001', turnId: 'turn-rec-001' } });
          } catch (err) {
            recordErrors.push(err);
          }
          finish({
            status: 'unknown',
            reason: 'turn_timeout',
            binding: { threadId: 'thread-rec-001', turnId: 'turn-rec-001' },
          });
        },
        reconcileRun: async (args) => {
          reconcileCalls.push(args);
          if (reconcileCalls.length === 1) {
            await firstReconcileGate.hold();
          }
          return {
            runId: args.runId,
            threadId: args.threadId,
            turnId: args.turnId,
            observedStatus: 'completed',
            hasFinalReply: true,
            preview: '实测已产出的终稿预览',
            replyExcerpt: '完整终稿摘录正文',
            replyTruncated: false,
            message: '已通过只读 thread/read 确认完成',
          };
        },
      },
      'agy-acp': {
        onStart: async (_spec, _ctx, { finish }) => {
          finish(await holdAcp.hold());
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    firstReconcileGate.release();
    holdAcp.release({ status: 'cancelled', reason: 'cleanup' });
  });

  const gptRun = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-rec-gpt', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: false, prompt: '待核实长任务' },
  });
  assert.equal(gptRun.ok, true);
  await h.assertIdle();

  const beforeRow = h.store.getRun(gptRun.data.runId);
  assert.equal(beforeRow.status, 'unknown');
  assert.equal(beforeRow.reason, 'turn_timeout');

  h.clock.advance(1_000);

  const p1 = h.call({ actor: ROOT_1, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
  const p2 = h.call({ actor: BOARD_1, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
  await firstReconcileGate.entered;
  assert.equal(reconcileCalls.length, 1, '同一 runId 并发 reconcile 必须单飞去重');
  assert.equal(reconcileCalls[0].threadId, 'thread-rec-001');
  assert.equal(reconcileCalls[0].turnId, 'turn-rec-001');
  assert.equal(reconcileCalls[0].timeoutMs, 15_000);
  assert.equal(reconcileCalls[0].project.root, h.projRoot);

  firstReconcileGate.release();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(res1.data.observedStatus, 'completed');

  const res3 = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
  assert.equal(res3.ok, true);
  assert.equal(reconcileCalls.length, 2);

  const afterRow = h.store.getRun(gptRun.data.runId);
  assert.equal(afterRow.status, 'unknown');
  assert.equal(afterRow.updatedAt, beforeRow.updatedAt);

  const missingRec = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'reconcile', runId: 'run-missing' } });
  assert.equal(missingRec.ok, false);
  assert.equal(missingRec.error.code, ERROR_CODES.NOT_FOUND);

  const noThreadGpt = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-rec-nothread', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: false, prompt: '无线程失败' },
  });
  await h.assertIdle();
  const noThreadRec = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'reconcile', runId: noThreadGpt.data.runId } });
  assert.equal(noThreadRec.ok, false);
  assert.equal(noThreadRec.error.code, ERROR_CODES.UNSUPPORTED);

  const acpRun = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-rec-acp', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'acp' },
  });
  const acpRec = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'reconcile', runId: acpRun.data.runId } });
  assert.equal(acpRec.ok, false);
  assert.equal(acpRec.error.code, ERROR_CODES.UNSUPPORTED);
  assert.deepEqual(recordErrors, []);
});

test('6. service.call 非 ContractError 脱敏日志与非法 requestId 拒回显', async (t) => {
  const stderrChunks = [];
  const writeMock = t.mock.method(process.stderr, 'write', (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  t.after(() => writeMock.mock.restore());

  const h = createServiceHarness(t, { prefix: 'ovsr-svc-redact-', instanceId: 'inst-redact' });

  let listCallSeq = 0;
  const listMock = t.mock.method(h.store, 'listRuns', () => {
    listCallSeq += 1;
    if (listCallSeq === 1) {
      const e = new RangeError('SECRET_TOKEN_INTERNAL_ERR');
      e.code = 'EPIPE';
      throw e;
    }
    const e = new Error('SECRET_TOKEN_UNKNOWN_CODE_ERR');
    e.name = 'CustomSecretListError';
    e.code = 'E_LIST_BOOM_SECRET';
    throw e;
  });
  try {
    const boom1 = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'list' } });
    assert.equal(boom1.ok, false);
    assert.equal(boom1.error.code, 'INTERNAL_ERROR');
    const boom2 = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'list' } });
    assert.equal(boom2.ok, false);
    assert.equal(boom2.error.code, 'INTERNAL_ERROR');
    const errText = stderrChunks.join('');
    assert.match(errText, /stage=service_call op=query errType=RangeError code=EPIPE\b/);
    assert.match(errText, /stage=service_call op=query errType=UnknownError code=UNKNOWN\b/);
    assertNoLeaks(errText, ['SECRET_TOKEN_INTERNAL_ERR', 'E_LIST_BOOM_SECRET'], 'stderr 脱敏日志');
  } finally {
    listMock.mock.restore();
  }

  for (const badReqId of ['', '   ', ' req-pad ', 'req with space', 'req\nline', 'salon.forged', 'SALON.forged']) {
    const badRes = await h.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: badReqId, projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(badRes.ok, false);
    assert.equal('requestId' in badRes.error, false, `非法 requestId ${JSON.stringify(badReqId)} 必须省略回显`);
  }
  const querySalonReq = await h.call({
    actor: ROOT_1,
    op: 'query',
    input: { view: 'request', requestId: 'salon.internal-missing' },
  });
  assert.equal(querySalonReq.ok, false);
  assert.equal(querySalonReq.error.code, ERROR_CODES.NOT_FOUND);
  assert.equal(querySalonReq.error.requestId, 'salon.internal-missing');
  await waitFor(() => listCallSeq === 2, { label: 'mocked listRuns executed twice' });
});
