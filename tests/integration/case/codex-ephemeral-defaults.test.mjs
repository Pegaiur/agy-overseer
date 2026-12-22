// tests/integration/case/codex-ephemeral-defaults.test.mjs — 端到端集成测试：
// 覆盖 codex-gpt 默认临时策略（single / 非盲 consult、改绑槽位与 custom-*）、显式 ephemeral:false 持久、
// 强制隔离轮不可被 false 解除、混合驱动不误伤、非 codex-gpt 单发 driver_param_unsupported、旧案续跑兼容与幂等三态冲突。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES, canonicalJson } from '../../../src/shared/contract.mjs';
import { classifySessionEligibility } from '../../../src/sidecar/session-reuse.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ACTOR_1 = Object.freeze({ subject: 'tester', conversationId: 'conv-1', projectIds: ['proj-1'] });

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('1. single（含改绑槽位与 custom-*）默认临时、显式 false 持久且非 codex-gpt 单发拒收 true/false', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-eph-single-');
  const seen = [];
  let seq = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: {
      revision: 1,
      source: 'workers.json',
      status: 'ok',
      byId: {
        worker: { id: 'worker', label: '改绑 GPT', adapter: 'codex-gpt', role: 'gpt', access: 'workspace-write', enabled: true },
        'heavy-worker': { id: 'heavy-worker', label: 'AGY', adapter: 'agy-acp', role: 'acp', access: 'workspace-write', model: 'gemini-helium', effort: 'xhigh', mode: 'auto', enabled: true },
        'custom-gpt': { id: 'custom-gpt', label: '自定义 GPT', adapter: 'codex-gpt', role: 'gpt', access: 'workspace-write', enabled: true },
        'custom-hermes': { id: 'custom-hermes', label: '自定义 Hermes', adapter: 'hermes-acp', role: 'hermes', access: 'workspace-write', enabled: true },
      },
      workers: [],
    },
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          seq += 1;
          const tid = `thr-s-${seq}`;
          const isEph = spec.input?.ephemeral === true;
          seen.push({ caseId: spec.caseId, memberId: spec.memberId, profile: spec.input?.profile, ephemeral: spec.input?.ephemeral, threadId: spec.input?.threadId });
          await ctx.beforeSend({ threadId: tid, ...(isEph ? { ephemeral: true } : {}) });
          finish({ status: 'completed', binding: { threadId: tid, turnId: `turn-${seq}`, ...(isEph ? { ephemeral: true } : {}) }, reportText: 'ok' });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seen.push({ caseId: spec.caseId, adapter: 'agy-acp', ephemeral: spec.input?.ephemeral });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'agy ok' });
        },
      }),
      createFakeDriver({ id: 'hermes-acp' }),
    ],
  });

  // 1a. 默认 single（gpt-expert / 改绑 worker / custom-gpt）均固化 codexDefaultEphemeral 且按 ephemeral:true 派发
  for (const [reqId, profile] of [['req-d-gpt', 'gpt-expert'], ['req-d-rebound', 'worker'], ['req-d-custom', 'custom-gpt']]) {
    const started = await h.startCase({
      input: {
        action: 'start',
        requestId: reqId,
        template: 'single',
        brief: `single ${profile}`,
        projectPath: projectDir,
        members: [{ id: 'm1', profile, purpose: 'research', access: 'read' }],
      },
    });
    await h.assertIdle();
    const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(c.config.codexDefaultEphemeral, true);
    assert.equal('ephemeral' in c.config, false);
    assert.equal(c.runs[0].binding.ephemeral, true);
    assert.equal(seen.at(-1).ephemeral, true);
  }

  // 1b. single 显式 ephemeral:false -> 持久线程但不放开自动跨轮复用
  const persistSingle = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-s-persist',
      template: 'single',
      ephemeral: false,
      brief: '需要核实续聊的长时查证',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'custom-gpt', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const cp = h.store.getCase(persistSingle.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cp.config.ephemeral, false);
  assert.equal(cp.config.codexDefaultEphemeral, undefined);
  assert.equal(cp.runs[0].binding.ephemeral, undefined);
  assert.equal(seen.at(-1).ephemeral, undefined);
  const elig = classifySessionEligibility({ caseRecord: cp, member: cp.members[0], run: cp.runs[0], adapter: 'codex-gpt' });
  assert.equal(elig.eligible, false);
  assert.equal(elig.reason, 'single_ephemeral');

  // 1c. 同 requestId 改变 ephemeral 三态必须报 REQUEST_CONFLICT
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-s-persist',
        template: 'single',
        brief: '需要核实续聊的长时查证',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'custom-gpt', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.REQUEST_CONFLICT,
  );

  // 1d. 非 codex-gpt 单发显式传 ephemeral（含 true 与 false）一律以 driver_param_unsupported 拒收
  for (const [reqId, profile, eph] of [
    ['req-rej-agy-t', 'heavy-worker', true],
    ['req-rej-agy-f', 'heavy-worker', false],
    ['req-rej-hrm-t', 'custom-hermes', true],
    ['req-rej-hrm-f', 'custom-hermes', false],
  ]) {
    await rejectsContractError(
      () => h.startCase({
        input: {
          action: 'start',
          requestId: reqId,
          template: 'single',
          ephemeral: eph,
          brief: '不应允许',
          projectPath: projectDir,
          members: [{ id: 'm1', profile, purpose: 'research', access: 'read' }],
        },
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'driver_param_unsupported' },
    );
  }
});

test('2. 混合驱动 consult 默认临时不误伤非 codex-gpt、旧案无标记续跑兼容不断链、强制隔离轮拒解除 false', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-eph-consult-');
  const seen = [];
  let seq = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: {
      revision: 1,
      source: 'workers.json',
      status: 'ok',
      byId: {
        'gpt-expert': { id: 'gpt-expert', label: 'GPT', adapter: 'codex-gpt', role: 'gpt', access: 'workspace-write', enabled: true },
        worker: { id: 'worker', label: 'AGY', adapter: 'agy-acp', role: 'acp', access: 'workspace-write', model: 'gemini-helium', effort: 'high', mode: 'auto', enabled: true },
        'custom-h': { id: 'custom-h', label: 'Hermes', adapter: 'hermes-acp', role: 'hermes', access: 'workspace-write', enabled: true },
      },
      workers: [],
    },
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          seq += 1;
          const isEph = spec.input?.ephemeral === true;
          const tid = spec.input?.threadId || `thr-c-${seq}`;
          seen.push({ caseId: spec.caseId, memberId: spec.memberId, adapter: 'codex-gpt', ephemeral: spec.input?.ephemeral, threadId: spec.input?.threadId });
          await ctx.beforeSend({ threadId: tid, ...(isEph ? { ephemeral: true } : {}) });
          finish({
            status: 'completed',
            binding: { threadId: tid, turnId: `turn-${seq}`, ...(isEph ? { ephemeral: true } : {}) },
            reportText: 'gpt ok\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
          });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seen.push({ caseId: spec.caseId, memberId: spec.memberId, adapter: 'agy-acp', ephemeral: spec.input?.ephemeral });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'agy ok' });
        },
      }),
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (spec, ctx, { finish }) => {
          seen.push({ caseId: spec.caseId, memberId: spec.memberId, adapter: 'hermes-acp', ephemeral: spec.input?.ephemeral });
          await ctx.beforeSend({ sessionId: `h-${spec.runId}` });
          finish({ status: 'completed', reportText: 'hermes ok' });
        },
      }),
    ],
  });

  // 2a. 新建混合驱动普通非盲 consult：codex-gpt 默认临时，agy-acp / hermes-acp 不被误伤
  const mixed = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-mixed-c1',
      template: 'consult',
      independentReview: false,
      brief: '混合驱动非盲咨询',
      projectPath: projectDir,
      members: [
        { id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        { id: 'a1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'h1', profile: 'custom-h', adapter: 'hermes-acp', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const cMixed = h.store.getCase(mixed.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cMixed.config.codexDefaultEphemeral, true);
  assert.equal(seen.find((x) => x.caseId === cMixed.id && x.memberId === 'g1').ephemeral, true);
  assert.equal(seen.find((x) => x.caseId === cMixed.id && x.memberId === 'a1').ephemeral, undefined);
  assert.equal(seen.find((x) => x.caseId === cMixed.id && x.memberId === 'h1').ephemeral, undefined);

  // 2b. 强制隔离轮（盲审 consult、review_loop.review）即使显式传 ephemeral:false 仍强制临时
  const blindFalse = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-blind-eph-false',
      template: 'consult',
      independentReview: true,
      ephemeral: false,
      brief: '盲审不可解除临时',
      projectPath: projectDir,
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  assert.equal(seen.find((x) => x.caseId === blindFalse.receipt.caseId).ephemeral, true);

  const reviewFalse = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rl-eph-false',
      template: 'review_loop',
      ephemeral: false,
      brief: '评审阶段不可解除临时',
      projectPath: projectDir,
      members: [
        { id: 'a1', profile: 'worker', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'r1', profile: 'gpt-expert', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.equal(seen.find((x) => x.caseId === reviewFalse.receipt.caseId && x.memberId === 'r1').ephemeral, true);

  // 2b-extra. ask_reply 即使遗留 run.input.threadId + ephemeral:false，仍强制剥离 threadId 并按 ephemeral:true 派发（零锁键派生）
  const { createCaseDispatcher } = await import('../../../src/sidecar/case-dispatch.mjs');
  const dispatcher = createCaseDispatcher({ store: h.store, driverRegistry: h.driverRegistry, instanceId: 'inst-ask-iso' });
  const askCase = {
    id: 'case-ask-iso',
    template: 'consult',
    title: 'ask_reply 强制隔离',
    brief: 'ask_reply 不允许 threadId 例外',
    projectId: 'p1',
    projectRoot: projectDir,
    members: [{ id: 'g1', alias: 'G1', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'research', access: 'read', sessionKey: 'codex-thread:thr-main' }],
    config: { ephemeral: false, threadId: 'thr-cfg', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
  };
  const askRun = { id: 'r-ask-stray', segment: 1, adapter: 'codex-gpt', purpose: 'research', access: 'read', input: { phase: 'ask_reply', ephemeral: false, threadId: 'thr-stray', question: '核实' } };
  const askTrigger = { kind: 'ask', fromMember: 'a1', payload: { phase: 'ask_reply', question: '核实' } };
  const askPrep = dispatcher.prepareRunSpec({
    caseRecord: askCase,
    run: askRun,
    member: askCase.members[0],
    triggerPost: askTrigger,
    workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir, cwdRel: '', gitState: 'none' } },
    driverEffectiveCaps: { stop: 'external' },
  });
  assert.equal(askPrep.spec.input.ephemeral, true);
  assert.equal(askPrep.spec.input.threadId, undefined);
  assert.equal(dispatcher.resolvePreStartExclusiveKeys({ caseRecord: askCase, member: askCase.members[0], run: askRun, triggerPost: askTrigger, adapter: 'codex-gpt' }).sessionKey, null);

  // 2c. 历史旧案兼容：模拟升级前已落库且缺失 codexDefaultEphemeral/ephemeral 的非盲 consult，续跑保持持久复用
  const legacy = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-legacy-c1',
      template: 'consult',
      ephemeral: false,
      brief: '历史持久咨询',
      maxRuns: 4,
      projectPath: projectDir,
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const legacyBefore = h.store.getCase(legacy.receipt.caseId, { viewer: 'internal_gather' });
  const oldThreadId = legacyBefore.runs[0].binding.threadId;
  // 模拟升级前旧库 config_json：剥离 ephemeral 与 codexDefaultEphemeral
  const strippedConfig = { ...legacyBefore.config };
  delete strippedConfig.ephemeral;
  delete strippedConfig.codexDefaultEphemeral;
  const rawDb = new DatabaseSync(h.storeHarness.dbPath);
  try {
    rawDb.prepare('UPDATE cases SET config_json = ? WHERE id = ?').run(JSON.stringify(strippedConfig), legacyBefore.id);
  } finally {
    rawDb.close();
  }

  await h.resume({
    requestId: 'req-legacy-c2',
    caseId: legacyBefore.id,
    expectedRevision: legacyBefore.revision,
    next: 'continue',
    message: '升级后续聊',
  });
  await h.assertIdle();
  const legacyAfter = h.store.getCase(legacyBefore.id, { viewer: 'internal_gather' });
  assert.equal(legacyAfter.runs.length, 2);
  assert.equal(legacyAfter.runs[1].binding.threadId, oldThreadId);
  assert.equal(legacyAfter.runs[1].binding.ephemeral, undefined);
  assert.equal(legacyAfter.runs[1].binding.resumedFromRunId, legacyBefore.runs[0].id);
});

test('3. 真实 Service 入口：旧案显式 ephemeral:false 幂等重放兼容且新案严格区分三态', async (t) => {
  const otherDir = withTempDir(t, 'ovsr-eph-other-');
  let startCount = 0;
  const h = createServiceHarness(t, {
    prefix: 'ovsr-eph-replay-',
    instanceId: 'inst-eph-replay',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          startCount += 1;
          const tid = `thr-rep-${startCount}`;
          const isEph = spec.input?.ephemeral === true;
          await ctx.beforeSend({ threadId: tid, ...(isEph ? { ephemeral: true } : {}) });
          finish({
            status: 'completed',
            binding: { threadId: tid, turnId: `turn-${startCount}`, ...(isEph ? { ephemeral: true } : {}) },
            reportText: 'ok',
          });
        },
      },
    },
  });

  // 辅助：将已落库的新案改造为 da98022 旧案格式（去掉 ephemeralTriState、折叠 canonicalIntent 中的 ephemeral:false、剥离 config 新字段）
  const downgradeToLegacyStart = (requestId, caseId) => {
    const rawDb = new DatabaseSync(h.storeHarness.dbPath);
    try {
      const cRow = rawDb.prepare('SELECT config_json FROM cases WHERE id = ?').get(caseId);
      const cfg = JSON.parse(cRow.config_json);
      delete cfg.ephemeral;
      delete cfg.codexDefaultEphemeral;
      rawDb.prepare('UPDATE cases SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), caseId);

      const pRow = rawDb.prepare('SELECT id, payload_json FROM posts WHERE request_id = ?').get(requestId);
      const payload = JSON.parse(pRow.payload_json);
      delete payload.ephemeralTriState;
      if (payload.intent) delete payload.intent.ephemeral;
      const parsedCanonical = JSON.parse(payload.canonicalIntent);
      delete parsedCanonical.ephemeral;
      payload.canonicalIntent = canonicalJson(parsedCanonical);
      rawDb.prepare('UPDATE posts SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), pRow.id);
    } finally {
      rawDb.close();
    }
  };

  // 3a. 旧案 dispatch：显式 ephemeral:false 与省略字段均命中原回执，true / 篡改 prompt / 换目录报 REQUEST_CONFLICT
  const legacyDispatchInput = {
    requestId: 'req-leg-disp',
    projectId: 'proj-1',
    profile: 'gpt-expert',
    ephemeral: false,
    prompt: '旧案单发查证',
  };
  const dOrig = await h.call({ actor: ACTOR_1, op: 'dispatch', input: legacyDispatchInput });
  assert.equal(dOrig.ok, true);
  await h.assertIdle();
  downgradeToLegacyStart(legacyDispatchInput.requestId, dOrig.data.caseId);
  const countAfterD = startCount;

  const dRepFalse = await h.call({ actor: ACTOR_1, op: 'dispatch', input: legacyDispatchInput });
  assert.equal(dRepFalse.ok, true);
  assert.deepEqual(dRepFalse.data, dOrig.data);

  const { ephemeral: _omitD, ...legacyDispatchOmit } = legacyDispatchInput;
  const dRepOmit = await h.call({ actor: ACTOR_1, op: 'dispatch', input: legacyDispatchOmit });
  assert.equal(dRepOmit.ok, true);
  assert.deepEqual(dRepOmit.data, dOrig.data);

  const dRepTrue = await h.call({ actor: ACTOR_1, op: 'dispatch', input: { ...legacyDispatchInput, ephemeral: true } });
  assert.equal(dRepTrue.ok, false);
  assert.equal(dRepTrue.error.code, ERROR_CODES.REQUEST_CONFLICT);

  const dRepTampered = await h.call({ actor: ACTOR_1, op: 'dispatch', input: { ...legacyDispatchInput, prompt: '被篡改' } });
  assert.equal(dRepTampered.ok, false);
  assert.equal(dRepTampered.error.code, ERROR_CODES.REQUEST_CONFLICT);

  const { projectId: _pid, ...dBaseNoProj } = legacyDispatchInput;
  const dRepWrongDir = await h.call({ actor: ACTOR_1, op: 'dispatch', input: { ...dBaseNoProj, projectPath: otherDir } });
  assert.equal(dRepWrongDir.ok, false);
  assert.equal(dRepWrongDir.error.code, ERROR_CODES.REQUEST_CONFLICT);
  assert.equal(startCount, countAfterD);

  // 3b. 旧案非盲 consult：显式 ephemeral:false 与省略字段均命中原回执，true 报 REQUEST_CONFLICT
  const legacyConsultInput = {
    action: 'start',
    requestId: 'req-leg-cons',
    projectId: 'proj-1',
    template: 'consult',
    independentReview: false,
    ephemeral: false,
    brief: '旧案非盲咨询',
    members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
  };
  const cOrig = await h.call({ actor: ACTOR_1, op: 'case', input: legacyConsultInput });
  assert.equal(cOrig.ok, true);
  await h.assertIdle();
  downgradeToLegacyStart(legacyConsultInput.requestId, cOrig.data.caseId);
  const countAfterC = startCount;

  const cRepFalse = await h.call({ actor: ACTOR_1, op: 'case', input: legacyConsultInput });
  assert.equal(cRepFalse.ok, true);
  assert.deepEqual(cRepFalse.data, cOrig.data);

  const { ephemeral: _omitC, ...legacyConsultOmit } = legacyConsultInput;
  const cRepOmit = await h.call({ actor: ACTOR_1, op: 'case', input: legacyConsultOmit });
  assert.equal(cRepOmit.ok, true);
  assert.deepEqual(cRepOmit.data, cOrig.data);

  const cRepTrue = await h.call({ actor: ACTOR_1, op: 'case', input: { ...legacyConsultInput, ephemeral: true } });
  assert.equal(cRepTrue.ok, false);
  assert.equal(cRepTrue.error.code, ERROR_CODES.REQUEST_CONFLICT);
  assert.equal(startCount, countAfterC);

  // 3c. 新案（带 ephemeralTriState:true）严格区分省略与显式 false / true
  const newDispatchOmit = {
    requestId: 'req-new-disp-omit',
    projectId: 'proj-1',
    profile: 'gpt-expert',
    prompt: '新案默认临时单发',
  };
  const ndOrig = await h.call({ actor: ACTOR_1, op: 'dispatch', input: newDispatchOmit });
  assert.equal(ndOrig.ok, true);
  await h.assertIdle();
  const ndRepSame = await h.call({ actor: ACTOR_1, op: 'dispatch', input: newDispatchOmit });
  assert.equal(ndRepSame.ok, true);
  assert.deepEqual(ndRepSame.data, ndOrig.data);
  const ndRepFalse = await h.call({ actor: ACTOR_1, op: 'dispatch', input: { ...newDispatchOmit, ephemeral: false } });
  assert.equal(ndRepFalse.ok, false);
  assert.equal(ndRepFalse.error.code, ERROR_CODES.REQUEST_CONFLICT);
  const ndRepTrue = await h.call({ actor: ACTOR_1, op: 'dispatch', input: { ...newDispatchOmit, ephemeral: true } });
  assert.equal(ndRepTrue.ok, false);
  assert.equal(ndRepTrue.error.code, ERROR_CODES.REQUEST_CONFLICT);

  const newConsultOmit = {
    action: 'start',
    requestId: 'req-new-cons-omit',
    projectId: 'proj-1',
    template: 'consult',
    independentReview: false,
    brief: '新案默认临时咨询',
    members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
  };
  const ncOrig = await h.call({ actor: ACTOR_1, op: 'case', input: newConsultOmit });
  assert.equal(ncOrig.ok, true);
  await h.assertIdle();
  const ncRepFalse = await h.call({ actor: ACTOR_1, op: 'case', input: { ...newConsultOmit, ephemeral: false } });
  assert.equal(ncRepFalse.ok, false);
  assert.equal(ncRepFalse.error.code, ERROR_CODES.REQUEST_CONFLICT);
});
