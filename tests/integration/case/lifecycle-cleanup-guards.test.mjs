// Batch 3B 回归测试：peer memoryKey 透传、AGY 持久会话目录闭案回收、开案能力探测去重与工作区键归一化一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { createPeerAskCoordinator, planEndTurnAskPeerDirective } from '../../../src/sidecar/peer.mjs';
import { cleanupClosedCaseSessionDirs } from '../../../src/sidecar/session-reuse.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { createFakeDriver, createFakeDriverRegistry } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

function makeInlineWorkers({ withHermes = false } = {}) {
  const presets = [
    { id: 'custom-agy-inline', label: 'Inline AGY', adapter: 'agy-acp', inlinePeer: true },
    { id: 'custom-agy-worker', label: 'AGY Worker', adapter: 'agy-acp' },
  ];
  if (withHermes) {
    presets.push(
      { id: 'custom-hermes-case', label: 'Hermes Case', adapter: 'hermes-acp', memoryScope: 'case', inlinePeer: true },
      { id: 'custom-hermes-run', label: 'Hermes Run', adapter: 'hermes-acp', memoryScope: 'run' },
    );
  }
  return buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, presets }),
    { source: 'file' },
  );
}

test('TD-P1-5：回合末与轮内 ask_peer 均透传 memoryKey（含 hermes-acp 互斥拦截与 memoryScope=run 不误继承）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p1-5-');
  const workers = makeInlineWorkers({ withHermes: true });
  const h = createEngineHarness(t, {
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
    drivers: [createFakeDriver({ id: 'agy-acp' }), createFakeDriver({ id: 'hermes-acp' })],
  });
  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-test-1',
    runsDir: h.storeHarness.runsDir,
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
  });

  const started = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-p1-5-main',
      template: 'consult',
      independentReview: false,
      peerMode: 'inline',
      maxRuns: 8,
      projectPath: projectDir,
      brief: 'hermes memoryKey peer reserve',
      members: [
        { id: 'm1', profile: 'custom-agy-inline', purpose: 'research', access: 'read', canAsk: ['hCase', 'hRun'] },
        { id: 'hCase', profile: 'custom-hermes-case', purpose: 'research', access: 'read' },
        { id: 'hRun', profile: 'custom-hermes-run', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'proj-h', root: projectDir },
    instanceId: 'inst-test-1',
    initialTriggerPost: { kind: 'solicit', fromMember: null, toMembers: ['m1'], payload: { phase: 'consult' } },
    initialRuns: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'consult' } }],
  });
  const caseRecord = h.store.getCase(started.case.id, { viewer: 'internal_gather' });
  const parentRun = started.runs[0];
  h.store.applyRunEvent({ runId: parentRun.id, instanceId: 'inst-test-1', event: { type: 'started' } });

  // 1a) 回合末 ask_peer 指向 hermes-case：planEndTurnAskPeerDirective 必须显式透传非空 memoryKey
  const endTurnPlanCase = planEndTurnAskPeerDirective({
    dispatcher: disp,
    caseRecord,
    run: parentRun,
    evaluation: {
      currentDepth: 0,
      action: { action: 'ask_peer', to: ['hCase'], question: 'need hermes case' },
      budgetCost: { total: 2, returnHold: 1 },
    },
  });
  assert.equal(endTurnPlanCase.ok, true);
  assert.equal(Object.hasOwn(endTurnPlanCase.reserve.runs[0], 'memoryKey'), true);
  assert.ok(endTurnPlanCase.reserve.runs[0].memoryKey, 'hermes-case 必须计算并透传非空 memoryKey');
  const expectedCaseMemKey = endTurnPlanCase.reserve.runs[0].memoryKey;

  // 1b) 轮内 ask_peer 指向 hermes-case：预留期即把 memoryKey 落库
  const inlineCoord = createPeerAskCoordinator({
    store: h.store,
    dispatcher: disp,
    getInstanceId: () => 'inst-test-1',
    launchPeerRun: () => new Promise(() => {}),
    stopPeerRun: () => {},
    defaultTimeoutMs: 60_000,
  });
  const tok = inlineCoord.issueToken(parentRun.id);
  const inlinePromise = inlineCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRun.id,
    peerToken: tok,
    to: 'hCase',
    question: 'inline hermes case',
  });
  let childCaseRun = null;
  for (let i = 0; i < 40; i += 1) {
    const cur = h.store.getCase(started.case.id, { viewer: 'internal_gather' });
    childCaseRun = cur.runs.find((r) => r.memberId === 'hCase') ?? null;
    if (childCaseRun) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(childCaseRun, '轮内 ask_peer 应成功预留 hCase 子 Run');
  assert.equal(childCaseRun.memoryKey, expectedCaseMemKey, '预留事务期即须落盘 hermes memoryKey');

  // 1c) 另开 Case 试图预留同一 memoryKey：在预留事务期即被 BUSY / memory_key_busy 拦截
  const other = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-p1-5-other',
      template: 'consult',
      independentReview: false,
      maxRuns: 4,
      projectPath: projectDir,
      brief: 'conflict check',
      members: [
        { id: 'x1', profile: 'custom-agy-inline', purpose: 'research', access: 'read', canAsk: ['x2'] },
        { id: 'x2', profile: 'custom-hermes-case', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'proj-h', root: projectDir },
    instanceId: 'inst-test-1',
    initialTriggerPost: { kind: 'solicit', fromMember: null, toMembers: ['x1'], payload: { phase: 'consult' } },
    initialRuns: [{ memberId: 'x1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'consult' } }],
  });
  assert.throws(
    () =>
      h.store.reserveRuns({
        caseId: other.case.id,
        triggerPost: { kind: 'ask', fromMember: 'x1', toMembers: ['x2'], payload: { inline: true } },
        runs: [{ memberId: 'x2', purpose: 'research', access: 'read', adapter: 'hermes-acp', memoryKey: expectedCaseMemKey, input: { phase: 'ask_reply' } }],
        instanceId: 'inst-test-1',
      }),
    (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'memory_key_busy',
    '活跃子 Run 的 memoryKey 必须在预留事务期触发互斥拦截',
  );

  // 2) memoryScope='run' 即使成员历史挂有 member.memoryKey，回合末均传 null，绝不误继承
  const memberWithStaleKey = {
    ...caseRecord,
    members: caseRecord.members.map((m) =>
      m.id === 'hRun' ? { ...m, memoryKey: 'hermes-stale-key-should-not-inherit' } : m,
    ),
  };
  const endTurnPlanRun = planEndTurnAskPeerDirective({
    dispatcher: disp,
    caseRecord: memberWithStaleKey,
    run: parentRun,
    evaluation: {
      currentDepth: 0,
      action: { action: 'ask_peer', to: ['hRun'], question: 'run scoped' },
      budgetCost: { total: 2, returnHold: 1 },
    },
  });
  assert.equal(endTurnPlanRun.ok, true);
  assert.equal(Object.hasOwn(endTurnPlanRun.reserve.runs[0], 'memoryKey'), true);
  assert.equal(endTurnPlanRun.reserve.runs[0].memoryKey, null, 'memoryScope=run 必须显式传 memoryKey: null');

  // 直接核实 store.reserveRuns 语义：显式 null 不继承、省略或 undefined 继承
  const reservedSeed = h.store.reserveRuns({
    caseId: other.case.id,
    triggerPost: { kind: 'ask', fromMember: 'x1', toMembers: ['x2'], payload: { inline: false } },
    runs: [{ memberId: 'x2', purpose: 'research', access: 'read', adapter: 'hermes-acp', memoryKey: 'mem-seed-x2', input: {} }],
    instanceId: 'inst-test-1',
  });
  h.store.settleRun({ runId: reservedSeed.runs[0].id, instanceId: 'inst-test-1', status: 'completed' });
  const rExplicitNull = h.store.reserveRuns({
    caseId: other.case.id,
    triggerPost: { kind: 'ask', fromMember: 'x1', toMembers: ['x2'], payload: { inline: false } },
    runs: [{ memberId: 'x2', purpose: 'research', access: 'read', adapter: 'hermes-acp', memoryKey: null, input: {} }],
    instanceId: 'inst-test-1',
  });
  assert.equal(rExplicitNull.runs[0].memoryKey, null, '显式 memoryKey: null 严禁继承历史 member.memoryKey');
  h.store.settleRun({ runId: rExplicitNull.runs[0].id, instanceId: 'inst-test-1', status: 'completed' });
  const rUndefined = h.store.reserveRuns({
    caseId: other.case.id,
    triggerPost: { kind: 'ask', fromMember: 'x1', toMembers: ['x2'], payload: { inline: false } },
    runs: [{ memberId: 'x2', purpose: 'research', access: 'read', adapter: 'hermes-acp', memoryKey: undefined, input: {} }],
    instanceId: 'inst-test-1',
  });
  assert.equal(rUndefined.runs[0].memoryKey, 'mem-seed-x2', '未传/undefined 时沿用 member.memoryKey');
  h.store.settleRun({ runId: rUndefined.runs[0].id, instanceId: 'inst-test-1', status: 'completed' });

  inlineCoord.cancelAllWaiters('test_cleanup');
  await inlinePromise;
});

test('TD-P2-1：AGY 首轮建持久目录后在 sourceContext 或 driver.start 早退，闭案清理孤儿目录且不误标 bound/不误删 unknown', async (t) => {
  const baseDir = withTempDir(t, 'ovsr-td-p2-1-');
  const projectDir = path.join(baseDir, 'proj');
  const wtBaseDir = path.join(baseDir, 'wt-base');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(wtBaseDir, { recursive: true });
  const wt = createWorktreeManager({ baseTempDir: wtBaseDir });
  const workers = makeInlineWorkers();

  // 1) 真实 agy-acp 在 sourceContext 失败早退：preStartBlocked 不误标 send_state='bound'，闭案后清理孤儿目录
  const realAgy = createAgyAcp({
    worktrees: wt,
    resolveExe: async () => 'agy.exe',
    spawnProcess: () => createFakeAcpProcess(() => {}),
  });
  const h1 = createEngineHarness(t, {
    worktreeManager: wt,
    workersState: workers,
    drivers: [
      {
        id: 'agy-acp',
        probe: async () => ({ available: true }),
        start: (spec, ctx) =>
          realAgy.start({ ...spec, sourceContext: { ok: false, reason: 'source_context_missing', message: 'missing source' } }, ctx),
      },
    ],
  });
  const s1 = await h1.startCase({
    input: {
      action: 'start',
      requestId: 'req-p2-1-src',
      template: 'review_loop',
      independentReview: false,
      projectPath: projectDir,
      brief: 'sourceContext early exit',
      members: [
        { id: 'author', profile: 'custom-agy-worker', purpose: 'implement', access: 'write' },
        { id: 'rev', profile: 'custom-agy-worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h1.assertIdle();
  const expectedDir1 = wt.getExpectedMemberSessionDir(s1.case.id, 'm1');
  assert.equal(fs.existsSync(expectedDir1), true, '首轮应已创建持久会话目录');
  const run1 = h1.store.getCase(s1.case.id, { viewer: 'internal_gather' }).runs[0];
  assert.equal(run1.status, 'blocked');
  assert.equal(run1.sendState, 'none', 'preStartBlocked 严禁误置 send_state=bound');
  assert.equal(run1.binding?.sessionDir, expectedDir1, '早退落账应记录真实持久目录');

  const c1Cur = h1.store.getCase(s1.case.id, { viewer: 'external' });
  await h1.controlCase({
    input: { action: 'close', requestId: 'req-p2-1-close-1', caseId: c1Cur.id, expectedRevision: c1Cur.revision },
  });
  assert.equal(fs.existsSync(expectedDir1), false, '闭案后应清理 sourceContext 早退遗留的孤儿目录');

  // 2) driver.start 同步抛错落 unknown：闭案但未 release 时保护目录不被误删，release 后立即清理
  const h2 = createEngineHarness(t, {
    worktreeManager: wt,
    workersState: workers,
    drivers: [
      {
        id: 'agy-acp',
        probe: async () => ({ available: true }),
        start: () => {
          throw new Error('sync start boom');
        },
      },
    ],
  });
  const s2 = await h2.startCase({
    input: {
      action: 'start',
      requestId: 'req-p2-1-start-err',
      template: 'review_loop',
      independentReview: false,
      projectPath: projectDir,
      brief: 'driver.start throw early exit',
      members: [
        { id: 'author', profile: 'custom-agy-worker', purpose: 'implement', access: 'write' },
        { id: 'rev', profile: 'custom-agy-worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h2.assertIdle();
  const expectedDir2 = wt.getExpectedMemberSessionDir(s2.case.id, 'm1');
  assert.equal(fs.existsSync(expectedDir2), true);
  const run2 = h2.store.getCase(s2.case.id, { viewer: 'internal_gather' }).runs[0];
  assert.equal(run2.status, 'unknown');
  assert.equal(run2.sendState, 'none');
  assert.equal(run2.binding?.sessionDir, expectedDir2);

  let c2Cur = h2.store.getCase(s2.case.id, { viewer: 'external' });
  await h2.controlCase({
    input: { action: 'close', requestId: 'req-p2-1-close-2', caseId: c2Cur.id, expectedRevision: c2Cur.revision },
  });
  assert.equal(fs.existsSync(expectedDir2), true, '未释放 unknown 占用时绝不得误删持久目录');

  c2Cur = h2.store.getCase(s2.case.id, { viewer: 'external' });
  await h2.controlCase({
    input: { action: 'release', requestId: 'req-p2-1-rel-2', caseId: c2Cur.id, expectedRevision: c2Cur.revision, runId: run2.id, confirmedStopped: true },
  });
  assert.equal(fs.existsSync(expectedDir2), false, 'release 释放 unknown 后应清理持久目录');

  // 3) 兜底：无 binding.sessionDir 但持有 agy-dir:<caseId>:<slot> 锁键的已闭案 AGY 运行也能按单一真相源清理目录
  const orphanFallbackCaseId = 'case-agy-fallback';
  const orphanFallbackDir = wt.ensureMemberSessionDir(orphanFallbackCaseId, 'm1');
  cleanupClosedCaseSessionDirs({
    caseRecord: {
      id: orphanFallbackCaseId,
      state: 'closed',
      members: [{ id: 'author' }],
      runs: [{ id: 'r-no-binding-dir', memberId: 'author', adapter: 'agy-acp', status: 'blocked', releasedAt: 100, sessionKey: `agy-dir:${orphanFallbackCaseId}:m1`, binding: { sessionMode: 'persistent' } }],
    },
    worktreeManager: wt,
  });
  assert.equal(fs.existsSync(orphanFallbackDir), false, '持有 agy-dir: 锁键且无 binding.sessionDir 时应按确定性路径清理孤儿目录');

  // 4) 越界路径守卫：篡改 binding.sessionDir 指向项目目录绝不得删除项目目录
  const sentinelFile = path.join(projectDir, 'keep-me.txt');
  fs.writeFileSync(sentinelFile, 'safe', 'utf8');
  cleanupClosedCaseSessionDirs({
    caseRecord: {
      id: 'case-tampered',
      state: 'closed',
      members: [{ id: 'author' }],
      runs: [{ id: 'r-tampered', memberId: 'author', adapter: 'agy-acp', status: 'blocked', releasedAt: 100, sessionKey: 'agy-dir:case-tampered:m1', binding: { sessionMode: 'persistent', sessionDir: projectDir } }],
    },
    worktreeManager: wt,
  });
  assert.equal(fs.existsSync(sentinelFile), true, '越界/篡改路径绝不得误删项目目录');
});

test('TD-P2-4：startCase 启动初始成员时驱动能力探测仅执行 1 次（透传 precheckedCapsByMemberId）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p2-4-');
  const workers = makeInlineWorkers();
  let probeCalls = 0;

  const baseRegistry = createFakeDriverRegistry({ drivers: [createFakeDriver({ id: 'agy-acp' })] });
  const countingRegistry = {
    ...baseRegistry,
    async resolveEffectiveCapabilities(args) {
      probeCalls += 1;
      return baseRegistry.resolveEffectiveCapabilities(args);
    },
  };

  const h = createEngineHarness(t, { driverRegistry: countingRegistry, workersState: workers });

  probeCalls = 0;
  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p2-4-consult',
      template: 'consult',
      independentReview: false,
      projectPath: projectDir,
      brief: 'single probe per member',
      members: [
        { id: 'c1', profile: 'custom-agy-worker', purpose: 'research', access: 'read' },
        { id: 'c2', profile: 'custom-agy-worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.equal(probeCalls, 2, 'consult 2 名初始成员的能力探测应各仅执行 1 次');

  probeCalls = 0;
  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p2-4-rl',
      template: 'review_loop',
      independentReview: false,
      maxRuns: 1,
      projectPath: projectDir,
      brief: 'single probe for review_loop lead',
      members: [
        { id: 'lead', profile: 'custom-agy-worker', purpose: 'implement', access: 'write' },
        { id: 'rev', profile: 'custom-agy-worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.equal(probeCalls, 1, 'review_loop 初始作者的能力探测应仅执行 1 次');
});

test('workspace 缺 checkoutKey 且含 gitState=git 时，startCase 与 Store 共享单一归一化避免 Hermes project 键漂移', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-ws-meta-parity-');
  const workers = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-h-proj', label: 'Hermes Project', adapter: 'hermes-acp', memoryScope: 'project' }],
    }),
    { source: 'file' },
  );
  const holdGate = createGate();
  t.after(() => holdGate.release());
  const h = createEngineHarness(t, {
    workersState: workers,
    drivers: [
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (_spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: 'hs-1' });
          await holdGate.hold();
          finish({ status: 'completed', reportText: 'done' });
        },
      }),
    ],
  });

  const wsNoKey = { checkoutRoot: projectDir, cwd: projectDir, gitState: 'git' };
  const s1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-ws-parity-1',
      template: 'single',
      projectPath: projectDir,
      brief: 'first git-state hermes project case',
      members: [{ id: 'h1', profile: 'custom-h-proj', purpose: 'research', access: 'read' }],
    },
    workspace: wsNoKey,
  });
  const keyAtStart = s1.runs[0].memoryKey;
  assert.ok(keyAtStart.startsWith('hermes:project:git_'), `预留键须与 gitState=git 一致：${keyAtStart}`);

  await assert.rejects(
    () =>
      h.startCase({
        input: {
          action: 'start',
          requestId: 'req-ws-parity-2',
          template: 'single',
          projectPath: projectDir,
          brief: 'second conflicting git-state hermes project case',
          members: [{ id: 'h2', profile: 'custom-h-proj', purpose: 'research', access: 'read' }],
        },
        workspace: wsNoKey,
      }),
    (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'memory_key_busy',
    '第二案须在 startCase 阶段即因同键 BUSY 被拦截，而非创建后才 blocked',
  );

  holdGate.release();
  await h.assertIdle();
  assert.equal(h.store.getRun(s1.runs[0].id, { viewer: 'internal_gather' }).memoryKey, keyAtStart);
});
