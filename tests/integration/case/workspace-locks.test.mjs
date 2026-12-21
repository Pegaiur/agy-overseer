// 工作区/资源键并发互斥锁与配置快照冻结集成测试（零真实 Git、零静态能力覆写）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('start 后续 Run 预留失败（direct 写冲突 BUSY）时当前段收口 waiting，不留空跑 running', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-lock-busy-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: spec.memberId === 'author' ? 'V1' : '通过，无需修改。' });
        },
      }),
    ],
  });

  const holder = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-lock-holder',
      template: 'review_loop',
      brief: '占住 direct 写锁',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-lock-conflict',
        template: 'review_loop',
        brief: '预留冲突收口 waiting',
        projectPath: projectDir,
        maxRuns: 4,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    }),
    ERROR_CODES.BUSY,
  );
  const busyStartCase = h.store.listCases({}).cases.find((c) => c.title === '预留冲突收口 waiting');
  assert.ok(busyStartCase);
  assert.equal(busyStartCase.state, 'waiting', '预留失败不得留下空跑 running Case');
  assert.ok(holder.receipt.caseId);
});

test('启动前可确定资源键（codex-thread 与 Hermes project 共享记忆域）并发同键拒 BUSY', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-lock-keys-');
  let gptStarts = 0;
  let hermesStarts = 0;
  const gptStartedGate = createGate();
  const gptHoldGate = createGate();
  const hermesStartedGate = createGate();
  const hermesHoldGate = createGate();

  const workersProj = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-h-proj', adapter: 'hermes-acp', memoryScope: 'project' }],
    }),
    { source: 'file' },
  );
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersProj,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (_spec, _ctx, { finish }) => {
          gptStarts += 1;
          gptStartedGate.enter();
          await gptHoldGate.hold();
          finish({ status: 'completed', reportText: 'gpt done' });
        },
      }),
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          hermesStarts += 1;
          hermesStartedGate.enter();
          await hermesHoldGate.hold();
          finish({ status: 'completed', reportText: 'hermes done' });
        },
      }),
    ],
  });
  t.after(() => {
    gptHoldGate.release();
    hermesHoldGate.release();
  });

  await h.startCase({
    input: { action: 'start', requestId: 'req-p12-gpt-1', template: 'single', threadId: 'thr-conc-1', brief: 'gpt 1', projectPath: projectDir, members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }] },
  });
  await rejectsContractError(
    () => h.startCase({
      input: { action: 'start', requestId: 'req-p12-gpt-2', template: 'single', threadId: 'thr-conc-1', brief: 'gpt 2', projectPath: projectDir, members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }] },
    }),
    ERROR_CODES.BUSY,
  );
  await gptStartedGate.entered;
  assert.equal(gptStarts, 1);

  await h.startCase({
    input: { action: 'start', requestId: 'req-p12-hm-1', template: 'single', brief: 'hm 1', projectPath: projectDir, members: [{ id: 'h1', profile: 'custom-h-proj', purpose: 'research', access: 'read' }] },
  });
  await rejectsContractError(
    () => h.startCase({
      input: { action: 'start', requestId: 'req-p12-hm-2', template: 'single', brief: 'hm 2', projectPath: projectDir, members: [{ id: 'h2', profile: 'custom-h-proj', purpose: 'research', access: 'read' }] },
    }),
    ERROR_CODES.BUSY,
  );
  await hermesStartedGate.entered;
  assert.equal(hermesStarts, 1);

  gptHoldGate.release();
  hermesHoldGate.release();
  await h.assertIdle();
});

test('dispatch 与 consult 在 probe await 期间热切换 workersState 时锁定入口快照 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-lock-toctou-');
  const startedAdapters = [];
  const codexCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { adapter: 'codex-gpt' } },
  });
  const agyCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 2,
    slots: { worker: { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high' } },
  });

  let liveState = buildEffectiveWorkerRegistry(codexCfg, { source: 'file' });
  const liveProxy = new Proxy(
    {},
    {
      get(_target, prop) { return Reflect.get(liveState, prop, liveState); },
      has(_target, prop) { return Reflect.has(liveState, prop); },
    },
  );

  let activeProbeGate = createGate();
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: liveProxy,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        // 省略 probeResult.capabilities，交由生产注册表使用 codex-gpt 真实静态能力（stop: 'external'）
        probe: async () => {
          await activeProbeGate.hold();
          return { id: 'codex-gpt', available: true, reason: null, warnings: [] };
        },
        onStart: async (spec, ctx, { finish }) => {
          startedAdapters.push({ runId: spec.runId, adapter: spec.adapter, model: spec.executionProfile?.model });
          await ctx.beforeSend({ threadId: `th-${spec.runId}` });
          finish({ status: 'completed', reportText: 'codex ok' });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          startedAdapters.push({ runId: spec.runId, adapter: spec.adapter, model: spec.executionProfile?.model });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'agy ok' });
        },
      }),
      createFakeDriver({ id: 'hermes-acp' }),
    ],
  });
  t.after(() => {
    activeProbeGate.release();
  });

  // 1) dispatch：显式传 workersState 时在 probe await 期间热切换 liveState
  const dispatchPromise = h.startCase({
    kind: 'dispatch',
    workersState: liveState,
    input: {
      requestId: 'toctou-dispatch-1',
      projectPath: projectDir,
      profile: 'worker',
      purpose: 'research',
      prompt: '快照冻结测试',
    },
  });
  await activeProbeGate.entered;
  liveState = buildEffectiveWorkerRegistry(agyCfg, { source: 'file' });
  activeProbeGate.release();

  const started = await dispatchPromise;
  await h.assertIdle();
  const cDispatch = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cDispatch.runs[0].adapter, 'codex-gpt');
  assert.equal(cDispatch.runs[0].execution.adapter, 'codex-gpt');
  assert.equal(cDispatch.runs[0].execution.registryRevision, 1);
  assert.equal(startedAdapters[0].adapter, 'codex-gpt');

  // 2) consult：未显式传 workersState、仅靠 liveProxy 在 probe 期间漂移
  liveState = buildEffectiveWorkerRegistry(codexCfg, { source: 'file' });
  activeProbeGate = createGate();
  const consultPromise = h.startCase({
    input: {
      action: 'start',
      requestId: 'toctou-consult-1',
      template: 'consult',
      projectPath: projectDir,
      brief: '多成员快照冻结',
      members: [{ id: 'c1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await activeProbeGate.entered;
  liveState = buildEffectiveWorkerRegistry(agyCfg, { source: 'file' });
  activeProbeGate.release();

  const cStarted = await consultPromise;
  await h.assertIdle();
  const cConsult = h.store.getCase(cStarted.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cConsult.runs[0].adapter, 'codex-gpt');
  assert.equal(cConsult.runs[0].execution.registryRevision, 1);
});
