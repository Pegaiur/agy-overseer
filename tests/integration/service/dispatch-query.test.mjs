// Sidecar Service 派发、工作区定位、看板投影、查询视图与完整 Run 生命周期集成测试（统一经 createServiceHarness，零静态 capabilities 漂移）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES, parseInput } from '../../../src/shared/contract.mjs';
import { makeActor } from '../../support/builders.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { delay, waitFor } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_1 = makeActor({ subject: 'app-root:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });
const BOARD_1 = makeActor({ subject: 'app-board:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });

test('1. 工作区定位与无权限门禁：WORKSPACE_REQUIRED / sessionRoot / WORKSPACE_AMBIGUOUS / workspaces[] 与 drain(waitingCases)', async (t) => {
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-ws-',
    instanceId: 'inst-ws-1',
    drivers: [
      createFakeDriver({ id: 'agy-acp' }),
      createFakeDriver({ id: 'codex-gpt' }),
      createFakeDriver({ id: 'hermes-acp', available: false }),
    ],
    serviceOpts: { hermesAvailable: false },
  });
  const altDir = path.join(h.rootDir, 'proj-alt');
  fs.mkdirSync(altDir, { recursive: true });

  // 缺工作区返回 WORKSPACE_REQUIRED
  const missing = await h.call({
    actor: BOARD_1,
    op: 'dispatch',
    input: { requestId: 'req-ws-missing', purpose: 'research', profile: 'worker', prompt: '缺工作区' },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, ERROR_CODES.WORKSPACE_REQUIRED);
  assert.equal(missing.error.accepted, false);
  assert.ok(Array.isArray(missing.error.candidates));

  // 通过 sessionRoot 透传自动定位，并归一化为 single Case
  const viaSessionRoot = await h.call({
    actor: BOARD_1,
    sessionRoot: h.projRoot,
    op: 'dispatch',
    input: { requestId: 'req-ws-session-root', purpose: 'research', profile: 'worker', prompt: '跟随会话根' },
  });
  assert.equal(viaSessionRoot.ok, true);
  assert.equal(viaSessionRoot.data.accepted, true);
  assert.ok(viaSessionRoot.data.caseId && viaSessionRoot.data.runId);
  assert.equal(viaSessionRoot.data.waitId, `${viaSessionRoot.data.caseId}.s1`);
  await h.assertIdle();

  // open_board / board_list / board_detail / case_list / open_scene(caseId)
  const openBoard = await h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  assert.equal(openBoard.ok, true);
  assert.equal(openBoard.data.cases.length, 1);

  const bList = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(bList.ok, true);
  assert.equal(bList.data.runs.length, 1);

  const bDetail = await h.call({ actor: BOARD_1, op: 'board_detail', input: { caseId: viaSessionRoot.data.caseId } });
  assert.equal(bDetail.ok, true);
  assert.equal(bDetail.data.id, viaSessionRoot.data.caseId);

  const singleList = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_list', template: 'single' } });
  assert.equal(singleList.ok, true);
  assert.equal(singleList.data.cases.length, 1);

  const sceneRes = await h.call({ actor: BOARD_1, op: 'open_scene', input: { caseId: viaSessionRoot.data.caseId } });
  assert.equal(sceneRes.ok, true);
  assert.equal(sceneRes.data.scene.opened, true);

  // 歧义 legacy projectId 返回 WORKSPACE_AMBIGUOUS + candidates
  const dupA = h.store.startCase({
    actor: ROOT_1,
    kind: 'dispatch',
    input: parseInput('dispatch', { requestId: 'req-dup-1', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: 'a' }),
    project: { projectId: 'dup-proj', root: h.projRoot },
    instanceId: 'inst-ws-1',
  });
  const dupB = h.store.startCase({
    actor: ROOT_1,
    kind: 'dispatch',
    input: parseInput('dispatch', { requestId: 'req-dup-2', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: 'b' }),
    project: { projectId: 'dup-proj', root: altDir },
    instanceId: 'inst-ws-1',
  });
  const amb = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-ws-amb', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: '歧义测试' },
  });
  assert.equal(amb.ok, false);
  assert.equal(amb.error.code, ERROR_CODES.WORKSPACE_AMBIGUOUS);
  assert.ok(Array.isArray(amb.error.candidates) && amb.error.candidates.length === 2);
  await rejectsContractError(
    () => h.workspaceEngine.resolveWorkspace({ projectId: 'dup-proj' }),
    ERROR_CODES.WORKSPACE_AMBIGUOUS,
  );
  h.store.settleRun({ runId: dupA.runs[0].id, instanceId: 'inst-ws-1', status: 'completed' });
  h.store.settleRun({ runId: dupB.runs[0].id, instanceId: 'inst-ws-1', status: 'completed' });

  // query(projects) 暴露结构化 workspaces[] 与计数
  const projRes = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeActivity: true, includeWorkers: true } });
  assert.equal(projRes.ok, true);
  assert.ok(Array.isArray(projRes.data.workspaces) && projRes.data.workspaces.length >= 2);
  assert.equal(typeof projRes.data.workspaces[0].checkoutRoot, 'string');
  assert.equal(Number.isSafeInteger(projRes.data.projects[0].activeRunCount), true);
  assert.equal(Number.isSafeInteger(projRes.data.projects[0].activeCaseCount), true);
  assert.equal(Number.isSafeInteger(projRes.data.projects[0].waitingCaseCount), true);

  // 排空允许 waitingCases 存在（勿用 makeCaseStartInput 传 projectId: undefined，避免默认参数回填触发双目标冲突）
  const waitingCase = await h.call({
    actor: ROOT_1,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-wait-case',
      template: 'consult',
      projectPath: h.projRoot,
      brief: '等待人工测试',
      members: [{ id: 'm1', profile: 'gpt-expert' }],
    },
  });
  assert.equal(waitingCase.ok, true);
  await h.assertIdle();
  assert.equal(h.service.getHealthCounts().waitingCases, 1);
  const drainRes = await h.drain({ ifInstanceId: 'inst-ws-1' });
  assert.equal(drainRes.draining, true);
  assert.equal(drainRes.waitingCases, 1);
});

test('2. 同项目并发只读参谋、open_scene 打开 project.root、query(status) 与 open_board 轻量首屏', async (t) => {
  const holdGate = createGate();
  const capturedSpecs = new Map();
  const boundErrors = [];
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-adv-',
    instanceId: 'inst-adv-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, _ctx, { finish }) => {
          capturedSpecs.set(spec.runId, spec);
          await holdGate.hold();
          finish({ status: 'completed', reason: 'completed' });
        },
      },
      'agy-acp': {
        onStart: async (spec, ctx, { finish }) => {
          capturedSpecs.set(spec.runId, spec);
          try {
            await ctx.record({ type: 'bound', binding: { workspace: spec.workspace } });
          } catch (err) {
            boundErrors.push(err);
          }
          await holdGate.hold();
          finish({ status: 'completed', reason: 'completed' });
        },
      },
    },
  });
  t.after(() => holdGate.release());
  h.registerBeforeDispose(() => holdGate.release());

  const advA = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-adv-a', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '参谋 A' },
  });
  const advB = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-adv-b', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '参谋 B' },
  });
  assert.equal(advA.ok, true);
  assert.equal(advB.ok, true);

  await waitFor(() => capturedSpecs.has(advA.data.runId) && capturedSpecs.has(advB.data.runId), { label: 'both advisors started' });
  const specA = capturedSpecs.get(advA.data.runId);
  assert.equal(specA.adapter, 'agy-acp');
  assert.equal(Number.isSafeInteger(specA.deadlineAt), true);
  assert.equal(specA.executionProfile.workerId, 'agy-expert');

  const advisorScene = await h.call({ actor: BOARD_1, op: 'open_scene', input: { runId: advA.data.runId } });
  assert.equal(advisorScene.ok, true);
  assert.equal(advisorScene.data.scene.opened, true);
  assert.equal(h.launchedFolders.length, 1);
  assert.equal(h.launchedFolders[0].toLowerCase(), h.projRoot.toLowerCase());

  const statusActive = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: advB.data.runId } });
  assert.equal(statusActive.ok, true);
  assert.equal(statusActive.data.status, 'starting');
  assert.equal(statusActive.data.caseId, advB.data.caseId);
  assert.equal(statusActive.data.purpose, 'research');
  assert.equal('prompt' in statusActive.data, false);

  const board = await h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  assert.equal(board.ok, true);
  assert.equal(board.data.bootstrapOnly, true);
  assert.equal(board.data.nextCursor, null);
  assert.equal(board.data.activeRunCount, 2);
  assert.equal(board.data.activeCaseCount, 2);
  assert.equal(board.data.waitingCaseCount, 0);
  assert.equal(Array.isArray(board.data.cases), true);
  assert.deepEqual(boundErrors, []);
});

test('3. query(view=projects) 按 SQLite 历史与 focusPath 聚合并保留原始大小写', async (t) => {
  let rootAlpha = '';
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-proj-view-',
    instanceId: 'inst-proj-1',
    initialProjects: (rootDir) => {
      rootAlpha = path.join(rootDir, 'MixedCaseAlpha');
      fs.mkdirSync(rootAlpha, { recursive: true });
      return { AlphaProj: { projectId: 'AlphaProj', root: rootAlpha } };
    },
  });

  const focusRes = await h.call({ actor: ROOT_1, sessionRoot: rootAlpha, op: 'query', input: { view: 'projects' } });
  assert.equal(focusRes.ok, true);
  assert.equal(focusRes.data.workspaces.length, 1);
  assert.ok(focusRes.data.workspaces[0].checkoutRoot.includes('MixedCaseAlpha'));

  const d = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-proj-alpha', projectPath: rootAlpha, purpose: 'research', profile: 'worker', prompt: 'hi' },
  });
  assert.equal(d.ok, true);

  const res = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects' } });
  assert.equal(res.ok, true);
  assert.equal(res.data.projects.length, 1);
  assert.ok(res.data.projects[0].root.includes('MixedCaseAlpha'));
  assert.equal(res.data.projects[0].available, true);
});

test('4. 幂等重放仅启一次适配器、跨端回查 request、query(case_*) / artifact(postId) 与 threadId 过滤', async (t) => {
  const startedRunIds = [];
  const holdGates = new Map();
  const contexts = new Map();
  let gptStarts = 0;

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-query-',
    instanceId: 'inst-q-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          gptStarts += 1;
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          contexts.set(spec.runId, ctx);
          startedRunIds.push(spec.runId);
          const outcome = await gate.hold();
          finish(outcome);
        },
      },
      'agy-acp': {},
    },
  });
  h.registerBeforeDispose(() => {
    for (const gate of holdGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });

  const disp1 = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-q-gpt-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '首轮 GPT' },
  });
  assert.equal(disp1.ok, true);
  const dispReplay = await h.call({
    actor: makeActor({ subject: 'app-root:other', conversationId: 'other', projectIds: ['proj-1'] }),
    op: 'dispatch',
    input: { requestId: 'req-q-gpt-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '首轮 GPT' },
  });
  assert.equal(dispReplay.ok, true);
  assert.equal(dispReplay.data.runId, disp1.data.runId);
  assert.equal(gptStarts, 1, '跨端同请求重放严禁二次启动适配器');

  const reqLookup = await h.call({
    actor: makeActor({ subject: 'app-root:other', conversationId: 'other', projectIds: [] }),
    op: 'query',
    input: { view: 'request', requestId: 'req-q-gpt-1' },
  });
  assert.equal(reqLookup.ok, true);
  assert.equal(reqLookup.data.runId, disp1.data.runId);

  await waitFor(() => holdGates.has(disp1.data.runId), { label: 'gpt run 1 started' });
  await contexts.get(disp1.data.runId).record({ type: 'bound', binding: { threadId: 'thr-int-target-01' } });
  const runDir = path.join(h.runsDir, disp1.data.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportPath, '报告段落。'.repeat(1200), 'utf8');
  holdGates.get(disp1.data.runId).release({
    status: 'completed',
    reason: 'completed',
    binding: { threadId: 'thr-int-target-01', turnId: 'turn-1' },
    result: { preview: '完成摘要', reportPath },
  });
  await h.assertIdle();

  const gptOther = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-q-gpt-2', projectId: 'proj-1', profile: 'gpt-expert', threadId: 'thr-int-other-02', prompt: '另一线程' },
  });
  assert.equal(gptOther.ok, true);
  await waitFor(() => holdGates.has(gptOther.data.runId), { label: 'gpt run 2 started' });
  holdGates.get(gptOther.data.runId).release({
    status: 'completed',
    reason: 'completed',
    binding: { threadId: 'thr-int-other-02', turnId: 'turn-2' },
  });
  await h.assertIdle();

  const filteredList = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'list', threadId: 'thr-int-target-01' } });
  assert.equal(filteredList.ok, true);
  assert.deepEqual(filteredList.data.runs.map((r) => r.runId), [disp1.data.runId]);

  const boardFiltered = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all', threadId: 'thr-int-target-01' } });
  assert.equal(boardFiltered.ok, true);
  assert.deepEqual(boardFiltered.data.runs.map((r) => r.runId), [disp1.data.runId]);

  const cList = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_list' } });
  assert.equal(cList.ok, true);
  assert.equal(cList.data.cases.length, 2);
  assert.equal(cList.data.cases[0].conversationId, ROOT_1.conversationId);

  const cStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId: disp1.data.caseId } });
  assert.equal(cStatus.ok, true);
  assert.equal(cStatus.data.state, 'closed');
  assert.equal('conversationId' in cStatus.data, false);
  assert.equal(Array.isArray(cStatus.data.unresolvedRunIds), true);
  assert.equal(Number.isSafeInteger(cStatus.data.activeRunCount), true);
  assert.ok(cStatus.data.blockingBlind && typeof cStatus.data.blockingBlind.blocked === 'boolean');
  assert.ok(cStatus.data.exit && cStatus.data.exit.class === 'converged');

  const cDetail = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_detail', caseId: disp1.data.caseId } });
  assert.equal(cDetail.ok, true);
  const deliveryPost = cDetail.data.posts.find((p) => p.kind === 'delivery' || p.kind === 'reply');
  assert.ok(deliveryPost);

  const artRun = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'artifact', runId: disp1.data.runId, kind: 'report' } });
  assert.equal(artRun.ok, true);
  assert.ok(Buffer.byteLength(artRun.data.content, 'utf8') <= 4096);

  const artPost = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'artifact', postId: deliveryPost.id, kind: 'report' } });
  assert.equal(artPost.ok, true);
  assert.equal(artPost.data.postId, deliveryPost.id);
});

test('5. 完整 Run 生命周期：GPT 自由报告 + 看板读详情/打开现场 + ACP 活跃期拒 drain(BUSY) + 停止后空闲排空', async (t) => {
  const acpStarted = createGate();
  const acpHold = createGate();
  const acpStopCalled = [];
  const deadlines = {};
  const recordErrors = [];
  let projRootRef = '';
  let runsDirRef = '';

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-lifecycle-',
    instanceId: 'inst-int-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          deadlines[spec.runId] = spec.deadlineAt;
          try {
            await ctx.record({ type: 'bound', binding: { threadId: 'thread-gpt-int-01' } });
            await ctx.record({ type: 'started', binding: { threadId: 'thread-gpt-int-01', turnId: 'turn-1' } });
          } catch (err) {
            recordErrors.push(err);
          }
          const runDir = path.join(runsDirRef, spec.runId);
          fs.mkdirSync(runDir, { recursive: true });
          const reportPath = path.join(runDir, 'report.md');
          fs.writeFileSync(reportPath, '# 自由回复\n这是一份未受 JSON 束缚的高质量调研报告。', 'utf8');
          finish({
            status: 'completed',
            reason: 'completed',
            binding: { threadId: 'thread-gpt-int-01', turnId: 'turn-1' },
            result: { preview: '自由回复', reportPath, reportBytes: 60, evidence: [] },
          });
        },
      },
      'agy-acp': {
        onStart: async (spec, ctx, { finish, setStop }) => {
          deadlines[spec.runId] = spec.deadlineAt;
          setStop(() => {
            acpStopCalled.push(spec.runId);
            acpHold.release({ status: 'cancelled', reason: 'cancelled' });
          });
          try {
            await ctx.record({ type: 'bound', binding: { worktree: projRootRef, jobId: `job-${spec.runId}` } });
            await ctx.record({ type: 'started', binding: { worktree: projRootRef, jobId: `job-${spec.runId}` } });
          } catch (err) {
            recordErrors.push(err);
          }
          acpStarted.enter();
          finish(await acpHold.hold());
        },
      },
    },
  });
  projRootRef = h.projRoot;
  runsDirRef = h.runsDir;
  h.registerBeforeDispose(() => acpHold.release({ status: 'cancelled', reason: 'cleanup' }));

  const gptDisp = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-gpt-1', projectId: 'proj-1', purpose: 'research', ephemeral: false, prompt: '深入分析问题' },
  });
  assert.equal(gptDisp.ok, true);
  await h.assertIdle();
  assert.equal(deadlines[gptDisp.data.runId] === null || Number.isSafeInteger(deadlines[gptDisp.data.runId]), true);

  const detailRes = await h.call({ actor: BOARD_1, op: 'board_detail', input: { runId: gptDisp.data.runId } });
  assert.equal(detailRes.ok, true);
  assert.equal(detailRes.data.status, 'completed');
  const artifactRes = await h.call({ actor: BOARD_1, op: 'board_detail', input: { runId: gptDisp.data.runId, artifactKind: 'report' } });
  assert.equal(artifactRes.ok, true);
  assert.ok(artifactRes.data.content.includes('未受 JSON 束缚'));

  const openRes = await h.call({ actor: BOARD_1, op: 'open_scene', input: { runId: gptDisp.data.runId } });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.data.scene.opened, true);

  const acpDisp = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-acp-1', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: '调研功能' },
  });
  assert.equal(acpDisp.ok, true);
  await acpStarted.entered;
  assert.equal(Number.isSafeInteger(deadlines[acpDisp.data.runId]), true);

  await rejectsContractError(() => h.drain({ ifInstanceId: 'inst-int-1' }), ERROR_CODES.BUSY);

  const otherRoot = makeActor({ subject: 'app-root:conv-int-other-9999', conversationId: 'conv-int-other-9999', projectIds: ['proj-1'] });
  const stopRes = await h.call({ actor: otherRoot, op: 'stop', input: { requestId: 'req-stop-int-1', runId: acpDisp.data.runId } });
  assert.equal(stopRes.ok, true);
  assert.deepEqual(stopRes.data.unresolvedRunIds, []);
  await h.assertIdle();
  assert.deepEqual(acpStopCalled, [acpDisp.data.runId]);
  assert.deepEqual(recordErrors, []);

  const drained = await h.drain({ ifInstanceId: 'inst-int-1' });
  assert.equal(drained.draining, true);
  assert.equal(drained.instanceId, 'inst-int-1');
  assert.equal(Number.isSafeInteger(drained.waitingCases), true);
});

test('6. case_status 与看板/详情视图一致投影 exit / unresolvedRunIds / blockingBlind / activeRunCount 且盲审零泄漏', async (t) => {
  const SECRET_REPLY = 'SECRET_BLIND_REPLY_BODY_DO_NOT_LEAK';
  const SECRET_QUESTION = 'SECRET_ASK_HUMAN_QUESTION_DO_NOT_LEAK';
  const SECRET_PATH = 'C:\\secret\\blind\\report.md';
  const pending = new Map();

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-exit-proj-',
    instanceId: 'inst-exit-1',
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart(spec, _ctx, { finish }) {
          pending.set(spec.runId, finish);
        },
      }),
      createFakeDriver({
        id: 'codex-gpt',
        onStart(spec, _ctx, { finish }) {
          pending.set(spec.runId, finish);
        },
      }),
    ],
  });
  h.registerBeforeDispose(() => {
    for (const finish of pending.values()) {
      finish({ status: 'cancelled', reason: 'cleanup' });
    }
    pending.clear();
  });

  // 启动带盲审的 review_loop：author 交付后两位评审并行
  const startRes = await h.call({
    actor: ROOT_1,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-exit-rl-1',
      template: 'review_loop',
      projectPath: h.projRoot,
      brief: '盲审零泄漏投影测试',
      maxReworks: 1,
      members: [
        { id: 'author', alias: '作者', profile: 'worker', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'rev1', alias: '评审1', profile: 'gpt-expert', role: 'reviewer', purpose: 'review', access: 'read' },
        { id: 'rev2', alias: '评审2', profile: 'agy-expert', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
  });
  assert.equal(startRes.ok, true);
  const caseId = startRes.data.caseId;
  const authorRunId = h.store.getCase(caseId).runs[0].id;

  // running 期 case_status.exit 必须为 null，activeRunCount >= 1
  const runningStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId } });
  assert.equal(runningStatus.ok, true);
  assert.equal(runningStatus.data.exit, null);
  assert.equal(runningStatus.data.activeRunCount, 1);
  assert.deepEqual(runningStatus.data.unresolvedRunIds, []);
  assert.equal(runningStatus.data.blockingBlind.blocked, false);

  // 作者完成进入盲审齐卷（rev1 / rev2 启动）
  await waitFor(() => pending.has(authorRunId), { label: 'author started' });
  pending.get(authorRunId)({ status: 'completed', reason: 'completed', result: { preview: '交付完成' } });
  pending.delete(authorRunId);

  await waitFor(() => pending.size === 2, { label: 'two reviewers started' });
  const [rev1Id, rev2Id] = [...pending.keys()];

  // 盲审进行中：case_status 报告 blockingBlind.state='in_flight'，零泄漏
  const inFlightStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId } });
  assert.equal(inFlightStatus.ok, true);
  assert.equal(inFlightStatus.data.blindReviewPending, true);
  assert.equal(inFlightStatus.data.blockingBlind.blocked, true);
  assert.equal(inFlightStatus.data.blockingBlind.state, 'in_flight');
  assert.equal(inFlightStatus.data.exit, null);

  // 首位评审交卷含 ask_human.question / preview / reportPath；第二位评审仍未交卷
  pending.get(rev1Id)({
    status: 'completed',
    reason: 'completed',
    result: {
      preview: SECRET_REPLY,
      reportPath: SECRET_PATH,
      text: `${SECRET_REPLY}\n\`\`\`ovsr-action\n{"action":"ask_human","question":"${SECRET_QUESTION}"}\n\`\`\``,
    },
  });
  pending.delete(rev1Id);
  await delay(30);

  const partialStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId } });
  const partialSerialized = JSON.stringify(partialStatus.data);
  for (const secret of [SECRET_REPLY, SECRET_QUESTION, SECRET_PATH]) {
    assert.equal(partialSerialized.includes(secret), false, `未齐卷 case_status 严禁泄漏：${secret}`);
  }

  // 第二位评审交卷 -> 齐卷广播并进入 needs_ruling / ask_human
  pending.get(rev2Id)({
    status: 'completed',
    reason: 'completed',
    result: {
      preview: 'ok',
      text: '已审查\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
    },
  });
  pending.delete(rev2Id);
  await h.assertIdle();

  const waitStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId } });
  assert.equal(waitStatus.ok, true);
  assert.equal(waitStatus.data.state, 'waiting');
  assert.equal(waitStatus.data.exit.class, 'needs_ruling');
  assert.equal(waitStatus.data.exit.reason, 'ask_human');
  assert.ok(Array.isArray(waitStatus.data.exit.suggestedActions) && waitStatus.data.exit.suggestedActions.length >= 1);
  assert.equal(JSON.stringify(waitStatus.data).includes(SECRET_QUESTION), false, 'case_status.exit 严禁包含 ask_human.question');

  // 对齐检查：open_board / board_list / board_detail / case_detail / case_list 一致暴露 exit / unresolvedRunIds / blockingBlind / activeRunCount
  const openBoard = await h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  const boardList = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  const boardDetail = await h.call({ actor: BOARD_1, op: 'board_detail', input: { caseId } });
  const caseDetail = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_detail', caseId, projection: 'compact' } });
  const caseList = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_list', projection: 'compact' } });
  for (const [label, item] of [
    ['open_board', openBoard.data.cases.find((c) => c.caseId === caseId)],
    ['board_list', boardList.data.cases.find((c) => c.caseId === caseId)],
    ['board_detail', boardDetail.data],
    ['case_detail', caseDetail.data],
    ['case_list', caseList.data.cases.find((c) => c.caseId === caseId)],
  ]) {
    assert.ok(item, `${label} 应包含目标委托`);
    assert.equal(item.exit?.class, 'needs_ruling', `${label} 应暴露 exit.class`);
    assert.equal(item.exit?.reason, 'ask_human', `${label} 应暴露 exit.reason`);
    assert.deepEqual(item.unresolvedRunIds, [], `${label} 应暴露 unresolvedRunIds`);
    assert.ok(item.blockingBlind && typeof item.blockingBlind.blocked === 'boolean', `${label} 应暴露 blockingBlind`);
    assert.equal(item.activeRunCount, 0, `${label} 应暴露 activeRunCount`);
  }

  // 歧义出点省略 next -> ruling_direction_required 须通过 Service 透传 suggestedActions
  const ambiguousResume = await h.call({
    actor: ROOT_1,
    op: 'case',
    input: {
      action: 'resume',
      requestId: 'req-exit-ambig-1',
      caseId,
      expectedRevision: waitStatus.data.revision,
    },
  });
  assert.equal(ambiguousResume.ok, false);
  assert.equal(ambiguousResume.error.code, ERROR_CODES.INVALID_INPUT);
  assert.equal(ambiguousResume.error.reason, 'ruling_direction_required');
  assert.ok(
    Array.isArray(ambiguousResume.error.suggestedActions) &&
    ambiguousResume.error.suggestedActions.includes('resume:rework') &&
    ambiguousResume.error.suggestedActions.includes('close'),
  );

  // Batch B2 回归：case_status 必须走轻量 store.getCaseStatus，不得触发重查询 store.getCase
  const origGetCase = h.store.getCase.bind(h.store);
  const origGetCaseStatus = h.store.getCaseStatus.bind(h.store);
  let getCaseCalls = 0;
  let getCaseStatusCalls = 0;
  h.store.getCase = (...args) => {
    getCaseCalls += 1;
    return origGetCase(...args);
  };
  h.store.getCaseStatus = (...args) => {
    getCaseStatusCalls += 1;
    return origGetCaseStatus(...args);
  };
  try {
    const lightStatus = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId } });
    assert.equal(lightStatus.ok, true);
    assert.equal(getCaseStatusCalls, 1, 'case_status 应调用 store.getCaseStatus');
    assert.equal(getCaseCalls, 0, 'case_status 严禁回退调用重查询 store.getCase');
    assert.deepEqual(lightStatus.data.exit, waitStatus.data.exit, '轻量 case_status exit 投影须与全量结果一致');
    assert.deepEqual(lightStatus.data.unresolvedRunIds, waitStatus.data.unresolvedRunIds);
    assert.deepEqual(lightStatus.data.blockingBlind, waitStatus.data.blockingBlind);
    assert.equal(lightStatus.data.activeRunCount, waitStatus.data.activeRunCount);
  } finally {
    h.store.getCase = origGetCase;
    h.store.getCaseStatus = origGetCaseStatus;
  }
});

test('projectRunStatus 仅对可见非临时非盲审 codex-gpt 回传 threadId 且不改动 compact 列表与隐蔽字段', async (t) => {
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-tid-',
    instanceId: 'inst-tid-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          const isEph = spec.input?.ephemeral === true;
          const tid = isEph ? 'thr-eph-secret' : 'thr-persist-visible';
          await ctx.record({ type: 'bound', binding: { threadId: tid, ...(isEph ? { ephemeral: true } : {}) } });
          finish({
            status: 'completed',
            reason: 'completed',
            binding: { threadId: tid, turnId: 'turn-1', ...(isEph ? { ephemeral: true } : {}) },
            result: { preview: 'done', usageSummary: { totalTokens: 42 } },
          });
        },
      },
      'agy-acp': {
        onStart: async (spec, ctx, { finish }) => {
          await ctx.record({ type: 'bound', binding: { threadId: 'thr-agy-should-hide', sessionId: 's-agy-1' } });
          finish({
            status: 'completed',
            reason: 'completed',
            binding: { threadId: 'thr-agy-should-hide', sessionId: 's-agy-1' },
          });
        },
      },
    },
  });

  const persistGpt = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rq-tid-persist', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: false, prompt: '持久 GPT' },
  });
  const defaultEphGpt = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rq-tid-default-eph', projectId: 'proj-1', profile: 'gpt-expert', prompt: '默认临时 GPT' },
  });
  const ephGpt = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rq-tid-eph', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: true, prompt: '临时 GPT' },
  });
  const agyRun = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rq-tid-agy', projectId: 'proj-1', profile: 'worker', prompt: 'AGY' },
  });
  await h.assertIdle();

  const stDefaultEph = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: defaultEphGpt.data.runId } });
  assert.equal(stDefaultEph.ok, true);
  assert.equal(Object.hasOwn(stDefaultEph.data, 'threadId'), false);

  const stPersist = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: persistGpt.data.runId } });
  assert.equal(stPersist.ok, true);
  assert.equal(stPersist.data.threadId, 'thr-persist-visible');
  assert.equal(Object.hasOwn(stPersist.data, 'sessionKey'), false);
  assert.equal(Object.hasOwn(stPersist.data, 'usageSummary'), false);

  const stEph = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: ephGpt.data.runId } });
  assert.equal(stEph.ok, true);
  assert.equal(Object.hasOwn(stEph.data, 'threadId'), false);

  const stAgy = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: agyRun.data.runId } });
  assert.equal(stAgy.ok, true);
  assert.equal(Object.hasOwn(stAgy.data, 'threadId'), false);

  const origGetRun = h.store.getRun.bind(h.store);
  try {
    h.store.getRun = (id) => ({ ...origGetRun(id), blindPending: true, hidden: true });
    const stBlind = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: persistGpt.data.runId } });
    assert.equal(stBlind.ok, true);
    assert.equal(Object.hasOwn(stBlind.data, 'threadId'), false);
  } finally {
    h.store.getRun = origGetRun;
  }

  const compactList = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'list', projection: 'compact' } });
  assert.equal(compactList.ok, true);
  for (const r of compactList.data.runs) {
    assert.equal(Object.hasOwn(r, 'threadId'), false);
  }
});
