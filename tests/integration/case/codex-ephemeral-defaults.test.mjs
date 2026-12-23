// tests/integration/case/codex-ephemeral-defaults.test.mjs — 端到端集成测试：
// 覆盖 codex-gpt 默认临时策略（single / 非盲 consult、改绑槽位与 custom-*）、显式 ephemeral:false 持久、
// 强制隔离轮不可被 false 解除、混合驱动不误伤、非 codex-gpt 单发 driver_param_unsupported、旧案续跑兼容与幂等三态冲突。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES, canonicalJson, isEphemeralRun } from '../../../src/shared/contract.mjs';
import { classifySessionEligibility, resolveMemberSessionPlan } from '../../../src/sidecar/session-reuse.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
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
  assert.equal(cp.runs[0].binding.sessionMode, undefined, '显式持久 single 严禁标为 sessionMode:ephemeral');
  assert.equal(isEphemeralRun(cp.runs[0]), false, '显式持久 single 必须判定为非临时以保留续聊与核实能力');
  assert.equal(seen.at(-1).ephemeral, undefined);
  const elig = classifySessionEligibility({ caseRecord: cp, member: cp.members[0], run: cp.runs[0], adapter: 'codex-gpt' });
  assert.equal(elig.eligible, false);
  assert.equal(elig.autoReuse, false);
  assert.equal(elig.persistentThread, true);
  assert.equal(elig.reason, 'single_no_auto_reuse');
  const persistPlan = resolveMemberSessionPlan({ caseRecord: cp, member: cp.members[0], run: cp.runs[0], workspaceDir: projectDir });
  assert.equal(persistPlan.mode, 'persistent_manual');
  assert.equal(persistPlan.sessionMeta, null);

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

test('4. TD-P1-4 & TD-P0-9：review_loop(independentReview=false, threadId) 不锁隔离评审者，Service 对 ephemeral_unsupported 保留 threadId', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-rl-thread-policy-');
  const seen = [];
  let seq = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          seq += 1;
          const isEph = spec.input?.ephemeral === true;
          const tid = spec.input?.threadId || `thr-rl-${seq}`;
          seen.push({
            memberId: spec.memberId,
            purpose: spec.input?.purpose,
            threadId: spec.input?.threadId,
            ephemeral: spec.input?.ephemeral,
          });
          await ctx.beforeSend({ threadId: tid, ...(isEph ? { ephemeral: true } : {}) });
          finish({
            status: 'completed',
            binding: { threadId: tid, turnId: `turn-rl-${seq}`, ...(isEph ? { ephemeral: true } : {}) },
            reportText:
              spec.memberId === 'r1'
                ? '审查通过\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```'
                : '实现完成',
          });
        },
      }),
    ],
  });

  // 4a. 双 codex-gpt 成员的 review_loop(independentReview=false, threadId)：不因同键自报 BUSY，author 消费 threadId，reviewer 强制临时
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rl-nonblind-tid',
      template: 'review_loop',
      independentReview: false,
      threadId: 'thr-author-continue-1',
      maxRuns: 4,
      brief: '作者续聊既有线程，评审者强制隔离临时',
      projectPath: projectDir,
      members: [
        { id: 'a1', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'r1', profile: 'gpt-expert', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  const cAfter = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cAfter.members.find((m) => m.id === 'a1').sessionKey, 'codex-thread:thr-author-continue-1');
  assert.equal(cAfter.members.find((m) => m.id === 'r1').sessionKey, undefined, '强制临时评审者严禁占用作者 threadId 锁键');
  const authorSeen = seen.find((s) => s.memberId === 'a1');
  const reviewerSeen = seen.find((s) => s.memberId === 'r1');
  assert.equal(authorSeen?.threadId, 'thr-author-continue-1');
  assert.equal(authorSeen?.ephemeral, undefined);
  assert.equal(reviewerSeen?.threadId, undefined);
  assert.equal(reviewerSeen?.ephemeral, true);

  // 4b. 直接调用 store.startCase（未传 initialRuns）亦按 resolveCodexEphemeralPolicy 仅锁 author、不锁 reviewer
  const directStoreCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-rl-store-direct-tid',
      template: 'review_loop',
      independentReview: false,
      threadId: 'thr-author-direct-2',
      brief: 'store 直建校验',
      projectPath: projectDir,
      members: [
        { id: 'a1', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'r1', profile: 'gpt-expert', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: projectDir },
  });
  const directInternal = h.store.getCase(directStoreCase.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(directInternal.members.find((m) => m.id === 'a1').sessionKey, 'codex-thread:thr-author-direct-2');
  assert.equal(directInternal.members.find((m) => m.id === 'r1').sessionKey, undefined);

  // 4c. Service 入口：默认临时 starting 态不亮 hasScene、board_detail({ caseId }) 同步剥离 threadId、ephemeral_unsupported 保留真实 threadId
  const defaultStartEntered = createGate();
  const defaultStartHold = createGate();
  const svc = createServiceHarness(t, {
    prefix: 'ovsr-svc-eph-unsup-',
    instanceId: 'inst-eph-unsup',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.rawPrompt?.includes('默认临时启动中')) {
            assert.equal(spec.input.ephemeral, true);
            defaultStartEntered.enter();
            await defaultStartHold.hold();
            finish({
              status: 'completed',
              binding: { threadId: 'thr-default-eph-hidden', turnId: 'turn-def-1', ephemeral: true },
              reportText: '默认临时完成',
            });
            return;
          }
          if (spec.rawPrompt?.includes('降级持久')) {
            finish({
              status: 'failed',
              reason: 'ephemeral_unsupported',
              binding: { threadId: 'thr-srv-degraded-88', ephemeral: false },
              message: '服务端降级持久',
            });
            return;
          }
          finish({
            status: 'completed',
            binding: { threadId: 'thr-srv-eph-hidden', turnId: 'turn-eph-1', ephemeral: true },
            reportText: '临时完成',
          });
        },
      },
    },
  });
  t.after(() => defaultStartHold.release());

  // 省略 ephemeral 的默认临时 GPT 单发：在 starting 态（bound 前）board_list 不得亮 hasScene / canOpenScene
  const defDisp = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: { requestId: 'req-svc-def-start', projectId: 'proj-1', profile: 'gpt-expert', prompt: '默认临时启动中' },
  });
  assert.equal(defDisp.ok, true);
  await defaultStartEntered.entered;
  const boardWhileStarting = await svc.call({ actor: ACTOR_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(boardWhileStarting.ok, true);
  const startingRunRow = boardWhileStarting.data.runs.find((r) => r.runId === defDisp.data.runId);
  assert.equal(startingRunRow.status, 'starting');
  assert.equal(startingRunRow.ephemeral, true);
  assert.equal(startingRunRow.hasScene, false, '默认临时轮在 starting 态严禁误亮 hasScene');
  assert.equal(startingRunRow.canOpenScene, false, '默认临时轮在 starting 态严禁误亮 canOpenScene');
  defaultStartHold.release();

  const degDisp = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: { requestId: 'req-svc-deg-1', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: true, prompt: '降级持久测试' },
  });
  assert.equal(degDisp.ok, true);
  const ephDisp = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: { requestId: 'req-svc-eph-1', projectId: 'proj-1', profile: 'gpt-expert', ephemeral: true, prompt: '纯临时测试' },
  });
  assert.equal(ephDisp.ok, true);
  await svc.assertIdle();

  // board_detail({ runId }) 与 board_detail({ caseId }) 均须剥离临时轮 binding.threadId
  const ephRunDetail = await svc.call({ actor: ACTOR_1, op: 'board_detail', input: { runId: ephDisp.data.runId } });
  const ephCaseDetail = await svc.call({ actor: ACTOR_1, op: 'board_detail', input: { caseId: ephDisp.data.caseId } });
  assert.equal(ephRunDetail.ok, true);
  assert.equal(ephRunDetail.data.threadId, undefined);
  assert.equal(ephRunDetail.data.binding?.threadId, undefined);
  assert.equal(ephCaseDetail.ok, true);
  assert.equal(ephCaseDetail.data.runs[0].threadId, undefined);
  assert.equal(ephCaseDetail.data.runs[0].binding?.threadId, undefined);

  const degStatus = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'status', runId: degDisp.data.runId } });
  assert.equal(degStatus.ok, true);
  assert.equal(degStatus.data.threadId, 'thr-srv-degraded-88', 'ephemeral_unsupported 必须保留真实 threadId');

  const degScene = await svc.call({ actor: ACTOR_1, op: 'open_scene', input: { runId: degDisp.data.runId } });
  assert.equal(degScene.ok, true);
  assert.equal(degScene.data.scene.opened, true);
  assert.equal(degScene.data.scene.copyId, 'thr-srv-degraded-88');

  const ephStatus = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'status', runId: ephDisp.data.runId } });
  assert.equal(ephStatus.ok, true);
  assert.equal(ephStatus.data.threadId, undefined, '临时轮 status 严禁暴露 threadId');

  const ephScene = await svc.call({ actor: ACTOR_1, op: 'open_scene', input: { runId: ephDisp.data.runId } });
  assert.equal(ephScene.ok, true);
  assert.equal(ephScene.data.scene.opened, false);
});

test('6. 历史旧库持久 single Codex（binding.sessionMode=ephemeral 且缺 binding.ephemeral）保留 threadId/hasScene/reconcile，真临时仍隔离', async (t) => {
  const reconciled = [];
  const svc = createServiceHarness(t, {
    adapters: {
      'codex-gpt': {
        onStart: async (_spec, _ctx, { finish }) => {
          finish({
            status: 'completed',
            binding: { threadId: 'thr-seed-placeholder', turnId: 'turn-seed-1' },
            reportText: 'seed 完成',
          });
        },
        reconcileRun: async ({ threadId, turnId }) => {
          reconciled.push({ threadId, turnId });
          return {
            observedStatus: 'completed',
            threadId,
            turnId,
          };
        },
      },
    },
  });

  // 1) 显式 ephemeral:false 的 single Codex 运行
  const explicitPersist = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: {
      requestId: 'req-legacy-persist-explicit',
      projectId: 'proj-1',
      profile: 'gpt-expert',
      ephemeral: false,
      prompt: '历史显式持久单发',
    },
  });
  assert.equal(explicitPersist.ok, true);
  // 2) 模拟升级前无 codexDefaultEphemeral 且无 ephemeral 字段的历史持久 single
  const legacyNoFlag = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: {
      requestId: 'req-legacy-persist-noflag',
      projectId: 'proj-1',
      profile: 'gpt-expert',
      prompt: '升级前持久单发',
    },
  });
  assert.equal(legacyNoFlag.ok, true);
  // 3) 真正默认临时 single（含 codexDefaultEphemeral:true，仅写 sessionMode:'ephemeral' 无 binding.ephemeral）
  const realEph = await svc.call({
    actor: ACTOR_1,
    op: 'dispatch',
    input: {
      requestId: 'req-legacy-real-eph',
      projectId: 'proj-1',
      profile: 'gpt-expert',
      prompt: '真正临时单发',
    },
  });
  assert.equal(realEph.ok, true);
  await svc.assertIdle();

  // 构造旧库现场：binding_json 携带历史 sessionMode:'ephemeral' 且省略 binding.ephemeral
  const rawDb = new DatabaseSync(svc.dbPath);
  try {
    rawDb
      .prepare('UPDATE runs SET binding_json = ?, turn_id = ? WHERE id = ?')
      .run(
        JSON.stringify({ sessionMode: 'ephemeral', threadId: 'thr-legacy-explicit-1', turnId: 'turn-leg-1' }),
        'turn-leg-1',
        explicitPersist.data.runId,
      );
    const noFlagCase = rawDb.prepare('SELECT config_json FROM cases WHERE id = ?').get(legacyNoFlag.data.caseId);
    const noFlagCfg = JSON.parse(noFlagCase.config_json);
    delete noFlagCfg.codexDefaultEphemeral;
    delete noFlagCfg.ephemeral;
    rawDb.prepare('UPDATE cases SET config_json = ? WHERE id = ?').run(JSON.stringify(noFlagCfg), legacyNoFlag.data.caseId);
    rawDb
      .prepare('UPDATE runs SET input_json = ?, binding_json = ?, turn_id = ? WHERE id = ?')
      .run(
        JSON.stringify({ prompt: '升级前持久单发', turnContext: { stage: 'single', round: 1 } }),
        JSON.stringify({ sessionMode: 'ephemeral', threadId: 'thr-legacy-noflag-2', turnId: 'turn-leg-2' }),
        'turn-leg-2',
        legacyNoFlag.data.runId,
      );
    rawDb
      .prepare('UPDATE runs SET binding_json = ?, turn_id = ? WHERE id = ?')
      .run(
        JSON.stringify({ sessionMode: 'ephemeral', threadId: 'thr-real-eph-3', turnId: 'turn-eph-3' }),
        'turn-eph-3',
        realEph.data.runId,
      );
  } finally {
    rawDb.close();
  }

  // 验证两条历史持久记录在 status / board_list / board_detail / reconcile 均保留持久语义
  for (const item of [
    { runId: explicitPersist.data.runId, caseId: explicitPersist.data.caseId, tid: 'thr-legacy-explicit-1', turnId: 'turn-leg-1' },
    { runId: legacyNoFlag.data.runId, caseId: legacyNoFlag.data.caseId, tid: 'thr-legacy-noflag-2', turnId: 'turn-leg-2' },
  ]) {
    const st = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'status', runId: item.runId } });
    assert.equal(st.ok, true);
    assert.equal(st.data.threadId, item.tid, `历史持久 ${item.tid} status 必须保留 threadId`);

    const board = await svc.call({ actor: ACTOR_1, op: 'board_list', input: { scope: 'all' } });
    const row = board.data.runs.find((r) => r.runId === item.runId);
    assert.equal(row.hasScene, true, `历史持久 ${item.tid} 看板必须亮 hasScene`);
    assert.equal(row.threadId, item.tid);

    const caseDetail = await svc.call({ actor: ACTOR_1, op: 'board_detail', input: { caseId: item.caseId } });
    assert.equal(caseDetail.data.runs[0].binding?.threadId, item.tid);

    const rec = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'reconcile', runId: item.runId } });
    assert.equal(rec.ok, true, `历史持久 ${item.tid} reconcile 不得误判 UNSUPPORTED: ${JSON.stringify(rec.error)}`);
    assert.equal(rec.data.observedStatus, 'completed');
    assert.equal(rec.data.threadId, item.tid);
    assert.equal(rec.data.turnId, item.turnId);
  }
  assert.equal(reconciled.length, 2);

  // 对照：真正临时 single 即使省略 binding.ephemeral 仍隐藏 threadId、关 hasScene 并拒 reconcile
  const ephStatus = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'status', runId: realEph.data.runId } });
  assert.equal(ephStatus.data.threadId, undefined);
  const ephBoard = await svc.call({ actor: ACTOR_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(ephBoard.data.runs.find((r) => r.runId === realEph.data.runId).hasScene, false);
  const ephRec = await svc.call({ actor: ACTOR_1, op: 'query', input: { view: 'reconcile', runId: realEph.data.runId } });
  assert.equal(ephRec.ok, false);
  assert.equal(ephRec.error.code, ERROR_CODES.UNSUPPORTED);
});
