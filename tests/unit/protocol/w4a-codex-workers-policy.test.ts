// tests/unit/protocol/w4a-codex-workers-policy.test.ts — Wave 4A 纯协议单测：Codex ephemeral 三态策略与 workers.json v2

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_SLOT_IDS,
  ContractError,
  DEFAULT_DRIVER_PRIORITY,
  ERROR_CODES,
  buildWorkerExecutionSnapshot,
  checkDriverCapabilityRequirements,
  createDefaultWorkersConfig,
  isEphemeralRun,
  listWorkersSortedByPriority,
  narrowDriverCapabilities,
  normalizeLegacySingleBinding,
  parseWorkersConfig,
  recommendWorkerAlternatives,
  resolveCodexEphemeralPolicy,
  resolveWorkerSlot,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
} from '@ovsr/protocol';

test('resolveCodexEphemeralPolicy 严格落地 0–6 级优先级与 5 条不可破坏规则', () => {
  // 优先级 0：严格按生效 adapter 判断，绝不按槽位名猜测
  const nonCodex = resolveCodexEphemeralPolicy({
    adapter: 'agy-acp',
    template: 'single',
    stage: 'review',
    caseConfig: { ephemeral: true, codexDefaultEphemeral: true },
  });
  assert.equal(nonCodex.isCodex, false);
  assert.equal(nonCodex.ephemeral, false);
  assert.equal(nonCodex.reason, 'non_codex');

  // 优先级 1：强制隔离轮恒临时，不受 ephemeral:false 或遗留 threadId 影响
  const forcedCases = [
    {
      name: 'ask_reply',
      input: {
        adapter: 'codex-gpt',
        stage: 'ask_reply',
        runInput: { ephemeral: false, threadId: 'thr-legacy' },
        caseConfig: { ephemeral: false, threadId: 'thr-case' },
      },
      expectedReason: 'forced_ask_reply',
    },
    {
      name: 'ask_trigger',
      input: {
        adapter: 'codex-gpt',
        via: 'ask',
        runInput: { ephemeral: false, threadId: 'thr-legacy' },
      },
      expectedReason: 'forced_ask_trigger',
    },
    {
      name: 'review always forces ephemeral (even without explicit retry)',
      input: {
        adapter: 'codex-gpt',
        template: 'review_loop',
        stage: 'review',
        independentReview: false,
        runInput: { ephemeral: false, threadId: 'thr-legacy' },
      },
      expectedReason: 'forced_review',
    },
    {
      name: 'independent blind consult always forces ephemeral (even without explicit retry)',
      input: {
        adapter: 'codex-gpt',
        template: 'consult',
        stage: 'consult',
        independentReview: true,
        caseConfig: { ephemeral: false, threadId: 'thr-case' },
      },
      expectedReason: 'forced_independent_consult',
    },
    {
      name: 'other independent blind review',
      input: {
        adapter: 'codex-gpt',
        template: 'salon',
        stage: 'custom_blind',
        independentReview: true,
        runInput: { ephemeral: false },
      },
      expectedReason: 'forced_independent_review',
    },
    {
      name: 'salon_blind explicitReviewRetry from triggerPost',
      input: {
        adapter: 'codex-gpt',
        template: 'salon',
        stage: 'salon_blind',
        triggerPost: { payload: { explicitReviewRetry: true } },
        runInput: { ephemeral: false, threadId: 'thr-seed' },
      },
      expectedReason: 'forced_salon_blind_retry',
    },
  ] as const;

  for (const tc of forcedCases) {
    const res = resolveCodexEphemeralPolicy(tc.input);
    assert.equal(res.isCodex, true, tc.name);
    assert.equal(res.ephemeral, true, tc.name);
    assert.equal(res.forcedIsolated, true, tc.name);
    assert.equal(res.suppressCaseThread, true, tc.name);
    assert.equal(res.suppressRunThread, true, tc.name);
    assert.equal(res.reason, tc.expectedReason, tc.name);
  }

  // 优先级 2：仅 salon_blind 正常首轮走独立持久 seed；review / 盲 consult 已统一在优先级 1 强制临时隔离
  const reviewForced = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'review_loop',
    stage: 'review',
    independentReview: false,
    runInput: { ephemeral: false, threadId: 'thr-legacy' },
  });
  assert.equal(reviewForced.isBlindSeed, false);
  assert.equal(reviewForced.forcedIsolated, true);
  assert.equal(reviewForced.suppressCaseThread, true);
  assert.equal(reviewForced.suppressRunThread, true);
  assert.equal(reviewForced.ephemeral, true);
  assert.equal(reviewForced.reason, 'forced_review');

  const consultForced = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    independentReview: true,
    caseConfig: { ephemeral: false, threadId: 'thr-case' },
  });
  assert.equal(consultForced.isBlindSeed, false);
  assert.equal(consultForced.forcedIsolated, true);
  assert.equal(consultForced.suppressCaseThread, true);
  assert.equal(consultForced.suppressRunThread, true);
  assert.equal(consultForced.ephemeral, true);
  assert.equal(consultForced.reason, 'forced_independent_consult');

  const blindSeed = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_blind',
    caseConfig: { threadId: 'thr-case-ignored' },
  });
  assert.equal(blindSeed.isBlindSeed, true);
  assert.equal(blindSeed.suppressCaseThread, true);
  assert.equal(blindSeed.suppressRunThread, false);
  assert.equal(blindSeed.ephemeral, false);
  assert.equal(blindSeed.reason, 'salon_blind_seed');

  const blindPrior = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_blind',
    hasPriorPersistentHistory: true,
  });
  assert.equal(blindPrior.ephemeral, true);
  assert.equal(blindPrior.reason, 'salon_blind_prior_exists');

  const blindExplicitTrue = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_blind',
    caseConfig: { ephemeral: true },
  });
  assert.equal(blindExplicitTrue.ephemeral, true);
  assert.equal(blindExplicitTrue.reason, 'salon_blind_explicit_ephemeral');

  // 优先级 3：Run 级显式值（非隔离时 input.threadId 优先持久，即使内部同时有 ephemeral:true）
  const runThreadWins = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    runInput: { threadId: 'thr-manual', ephemeral: true },
    caseConfig: { ephemeral: true, codexDefaultEphemeral: true },
  });
  assert.equal(runThreadWins.ephemeral, false);
  assert.equal(runThreadWins.reason, 'run_thread_id_persistent');

  const runExplicitTrue = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    runInput: { ephemeral: true },
    caseConfig: { ephemeral: false },
  });
  assert.equal(runExplicitTrue.ephemeral, true);
  assert.equal(runExplicitTrue.reason, 'run_explicit_ephemeral');

  const runExplicitFalse = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    runInput: { ephemeral: false },
    caseConfig: { ephemeral: true },
  });
  assert.equal(runExplicitFalse.ephemeral, false);
  assert.equal(runExplicitFalse.reason, 'run_explicit_persistent');

  // 优先级 4：Case 级显式值
  const caseTrue = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_turn',
    caseConfig: { ephemeral: true },
  });
  assert.equal(caseTrue.ephemeral, true);
  assert.equal(caseTrue.reason, 'case_explicit_ephemeral');

  const caseFalse = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    caseConfig: { ephemeral: false, codexDefaultEphemeral: true },
  });
  assert.equal(caseFalse.ephemeral, false);
  assert.equal(caseFalse.reason, 'case_explicit_persistent');

  const caseThread = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    caseConfig: { threadId: 'thr-case-1', codexDefaultEphemeral: true },
  });
  assert.equal(caseThread.ephemeral, false);
  assert.equal(caseThread.reason, 'case_thread_id_persistent');

  // 优先级 5：single 或非盲 consult 且固化 codexDefaultEphemeral:true
  const defaultEphSingle = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    caseConfig: { codexDefaultEphemeral: true },
  });
  assert.equal(defaultEphSingle.ephemeral, true);
  assert.equal(defaultEphSingle.defaultEphemeral, true);
  assert.equal(defaultEphSingle.reason, 'codex_default_ephemeral');

  const defaultEphConsult = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'ask_return',
    independentReview: false,
    caseConfig: { codexDefaultEphemeral: true },
  });
  assert.equal(defaultEphConsult.ephemeral, true);
  assert.equal(defaultEphConsult.defaultEphemeral, true);

  // 优先级 6：历史未标记旧案、作者主线程、公开 salon 严格保持持久语义
  const legacySingle = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    caseConfig: {},
  });
  assert.equal(legacySingle.ephemeral, false);
  assert.equal(legacySingle.reason, 'persistent_default');

  const publicSalon = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_turn',
    caseConfig: { codexDefaultEphemeral: true },
  });
  assert.equal(publicSalon.ephemeral, false);
  assert.equal(publicSalon.reason, 'persistent_default');
});

test('shouldPersistCodexDefaultEphemeral、外部参数校验、isEphemeralRun 与旧 single 误标剥离', () => {
  // 规则 2：仅新建 single 或非盲 consult 且同时省略 ephemeral 与 threadId 才固化 codexDefaultEphemeral
  assert.equal(shouldPersistCodexDefaultEphemeral({ template: 'single' }), true);
  assert.equal(
    shouldPersistCodexDefaultEphemeral({ template: 'consult', independentReview: false }),
    true,
  );
  assert.equal(
    shouldPersistCodexDefaultEphemeral({ template: 'consult', independentReview: true }),
    false,
  );
  assert.equal(shouldPersistCodexDefaultEphemeral({ template: 'single', ephemeral: false }), false);
  assert.equal(
    shouldPersistCodexDefaultEphemeral({ template: 'single', threadId: 'thr-1' }),
    false,
  );
  assert.equal(shouldPersistCodexDefaultEphemeral({ template: 'review_loop' }), false);

  // 外部校验：ephemeral:true + threadId 拒绝；ephemeral:false + threadId 允许
  assert.throws(
    () =>
      validateExternalCodexEphemeralInput({
        adapter: 'codex-gpt',
        ephemeral: true,
        threadId: 'thr-1',
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.doesNotThrow(() =>
    validateExternalCodexEphemeralInput({
      adapter: 'codex-gpt',
      ephemeral: false,
      threadId: 'thr-1',
    }),
  );

  // 非 Codex 单发显式传 ephemeral（含 false）报 INVALID_INPUT/driver_param_unsupported
  assert.throws(
    () =>
      validateExternalCodexEphemeralInput({
        adapter: 'agy-acp',
        template: 'single',
        ephemeral: false,
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'driver_param_unsupported',
  );

  // 混合驱动 consult 不误伤其他驱动
  assert.doesNotThrow(() =>
    validateExternalCodexEphemeralInput({
      template: 'consult',
      memberAdapters: ['agy-acp', 'codex-gpt', 'hermes-acp'],
      ephemeral: true,
    }),
  );

  // isEphemeralRun 优先级：binding.ephemeral===false > binding.ephemeral===true > binding.sessionMode==='ephemeral' > input.ephemeral===true > top-level
  assert.equal(
    isEphemeralRun({
      binding: { ephemeral: false, sessionMode: 'ephemeral' },
      input: { ephemeral: true },
      ephemeral: true,
    }),
    false,
  );
  assert.equal(
    isEphemeralRun({
      binding: { ephemeral: true },
      input: { ephemeral: false },
      ephemeral: false,
    }),
    true,
  );
  assert.equal(isEphemeralRun({ binding: { sessionMode: 'ephemeral' } }), true);
  assert.equal(isEphemeralRun({ input: { ephemeral: true }, ephemeral: false }), true);
  assert.equal(isEphemeralRun({ ephemeral: true }), true);

  // legacy-compat 样本 D：仅持久 Codex single 缺失 binding.ephemeral 时剥离历史误标 sessionMode:'ephemeral'
  const stripped = normalizeLegacySingleBinding(
    { sessionMode: 'ephemeral', threadId: 'thr-L', turnId: 'turn-L' },
    { template: 'single', adapter: 'codex-gpt', policyEphemeral: false },
  );
  assert.equal('sessionMode' in stripped, false);
  assert.equal(stripped.threadId, 'thr-L');

  const keptRealEph = normalizeLegacySingleBinding(
    { sessionMode: 'ephemeral', threadId: 'thr-E' },
    { template: 'single', adapter: 'codex-gpt', policyEphemeral: true },
  );
  assert.equal(keptRealEph.sessionMode, 'ephemeral');
});

test('workers.json v2 四槽三驱动改绑重算、坏项局部隔离、driverPriority 排序与冻结快照', () => {
  const def = createDefaultWorkersConfig();
  assert.equal(def.schemaVersion, 2);
  assert.equal(def.revision, 0);
  assert.deepEqual(Object.keys(def.slots), [...BUILTIN_SLOT_IDS]);
  assert.equal(def.slots.worker.adapter, 'agy-acp');
  assert.equal(def.slots.worker.model, 'gemini-helium');
  assert.equal(def.slots.worker.effort, 'high');
  assert.equal(def.slots['heavy-worker'].effort, 'xhigh');
  assert.equal(def.slots['agy-expert'].model, 'gemini-4-neon');
  assert.equal(def.slots['gpt-expert'].adapter, 'codex-gpt');
  assert.equal(def.slots['gpt-expert'].inlinePeer, false);

  // 四槽任意改绑三驱动：重算 role/mode/capabilities/memoryScope/inlinePeer，严禁继承旧驱动默认 model/effort
  const rebound = parseWorkersConfig({
    schemaVersion: 2,
    revision: 3,
    driverPriority: ['hermes-acp', 'codex-gpt'],
    slots: {
      worker: { adapter: 'hermes-acp' },
      'heavy-worker': { adapter: 'codex-gpt', effort: 'high' },
      'agy-expert': { adapter: 'codex-gpt', inlinePeer: true }, // 非法：codex 不支持 inlinePeer -> 局部回退默认
      'gpt-expert': {
        adapter: 'agy-acp',
        model: 'gemini-4-neon',
        effort: 'high',
        inlinePeer: true,
        label: 'Rebound AGY',
      },
    },
    presets: [
      { id: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'project', inlinePeer: true },
      { id: 'custom-dup', adapter: 'codex-gpt' },
      { id: 'custom-DUP', adapter: 'hermes-acp' }, // 大小写重名 -> 整组禁用
      { id: 'bad-id', adapter: 'agy-acp' },
    ],
  });

  assert.equal(rebound.revision, 3);
  assert.deepEqual(rebound.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);

  // worker 改绑 Hermes：不继承 gemini-helium/high，继承原槽 inlinePeer=true，memoryScope='case'
  assert.equal(rebound.slots.worker.adapter, 'hermes-acp');
  assert.equal(rebound.slots.worker.role, 'hermes');
  assert.equal(rebound.slots.worker.mode, null);
  assert.equal(rebound.slots.worker.model, null);
  assert.equal(rebound.slots.worker.effort, null);
  assert.equal(rebound.slots.worker.memoryScope, 'case');
  assert.equal(rebound.slots.worker.inlinePeer, true);

  // heavy-worker 改绑 Codex：inlinePeer 自动降 false
  assert.equal(rebound.slots['heavy-worker'].adapter, 'codex-gpt');
  assert.equal(rebound.slots['heavy-worker'].role, 'gpt');
  assert.equal(rebound.slots['heavy-worker'].model, null);
  assert.equal(rebound.slots['heavy-worker'].effort, 'high');
  assert.equal(rebound.slots['heavy-worker'].inlinePeer, false);

  // agy-expert 非法字段局部隔离为不可派发（严禁回落为默认 enabled: true 或默认模型）
  assert.equal(rebound.slots['agy-expert'].enabled, false);
  assert.equal(rebound.slots['agy-expert'].invalidReason, 'inline_peer_unsupported');
  assert.equal(rebound.slots['agy-expert'].model, null);
  assert.ok(rebound.workerWarnings.some((w) => w.includes('agy-expert') && w.includes('inline_peer_unsupported')));
  assert.throws(
    () => resolveWorkerSlot(rebound, 'agy-expert'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_config_invalid',
  );

  // gpt-expert 改绑 AGY 成功
  assert.equal(rebound.slots['gpt-expert'].adapter, 'agy-acp');
  assert.equal(rebound.slots['gpt-expert'].role, 'acp');
  assert.equal(rebound.slots['gpt-expert'].mode, 'auto');
  assert.equal(rebound.slots['gpt-expert'].inlinePeer, true);
  assert.equal(rebound.slots['gpt-expert'].label, 'Rebound AGY');

  // custom-* 预设校验：仅 custom-hermes 存活，重名组整组禁用，坏 ID 跳过
  assert.equal(rebound.presets.length, 1);
  assert.equal(rebound.presets[0]!.id, 'custom-hermes');
  assert.ok(rebound.workerWarnings.some((w) => w.includes('duplicate_preset_id_group_disabled:custom-dup')));

  // gpt-expert 绑 Codex 禁止修改 label/purposeHint；改绑 AGY 缺 model/effort 拒绝 -> 局部隔离不可派发
  const guarded = parseWorkersConfig({
    schemaVersion: 2,
    revision: 4,
    slots: {
      'gpt-expert': { label: 'Modified GPT' },
      worker: { adapter: 'agy-acp', model: null },
    },
  });
  assert.equal(guarded.slots['gpt-expert'].enabled, false);
  assert.equal(guarded.slots['gpt-expert'].invalidReason, 'gpt_expert_codex_label_immutable');
  assert.equal(guarded.slots.worker.enabled, false);
  assert.equal(guarded.slots.worker.invalidReason, 'agy_model_required');
  assert.ok(guarded.workerWarnings.some((w) => w.includes('gpt_expert_codex_label_immutable')));
  assert.ok(guarded.workerWarnings.some((w) => w.includes('agy_model_required')));

  // driverPriority 稳定排序与不可用 alternatives 推荐（非法隔离槽 agy-expert 严禁进入 alternatives）
  const sorted = listWorkersSortedByPriority(rebound);
  assert.equal(sorted[0]!.id, 'worker'); // hermes-acp (priority 0)
  assert.equal(sorted[1]!.id, 'custom-hermes'); // hermes-acp (priority 0)
  assert.equal(sorted[2]!.id, 'heavy-worker'); // codex-gpt (priority 1)
  const alts = recommendWorkerAlternatives(rebound, 'worker', {
    'hermes-acp': false,
    'codex-gpt': true,
    'agy-acp': true,
  });
  assert.deepEqual(alts, ['heavy-worker', 'gpt-expert']);

  // 冻结执行快照 snapshotVersion:1
  const frozen = buildWorkerExecutionSnapshot(rebound.slots.worker, rebound.revision);
  assert.equal(frozen.snapshotVersion, 1);
  assert.equal(frozen.workerId, 'worker');
  assert.equal(frozen.registryRevision, 3);
  assert.equal(frozen.adapter, 'hermes-acp');
  assert.equal(frozen.memoryScope, 'case');

  // resolveWorkerSlot 错误口径
  const disabledCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 5,
    slots: { worker: { enabled: false } },
  });
  assert.throws(
    () => resolveWorkerSlot(disabledCfg, 'worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_disabled',
  );
  assert.throws(
    () => resolveWorkerSlot(disabledCfg, 'custom-missing'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_preset_missing',
  );
});

test('workers.json v1 仅内存严格归一化为 v2 且坏配置回退 previous 快照', () => {
  const v1Raw = {
    schemaVersion: 1,
    revision: 4,
    slots: {
      worker: { model: 'gemini-4-carbon', effort: 'high' },
      'heavy-worker': { model: 'gemini-4-neon' }, // v1 非 GPT 缺 effort 未成对 -> 回退默认
    },
    presets: [
      { id: 'custom-opus', adapter: 'agy-acp', model: 'claude-opus-5-5', effort: 'xhigh' },
      { id: 'custom-codex', adapter: 'codex-gpt', model: 'gpt-5', effort: 'high' }, // v1 仅 AGY -> 拒绝
    ],
  };

  const normalized = parseWorkersConfig(v1Raw);
  assert.equal(normalized.schemaVersion, 2);
  assert.equal(normalized.revision, 4);
  assert.equal(normalized.normalizedFromV1, true);
  assert.deepEqual(normalized.driverPriority, DEFAULT_DRIVER_PRIORITY);
  assert.equal(normalized.slots.worker.model, 'gemini-4-carbon');
  assert.equal(normalized.slots['heavy-worker'].enabled, false);
  assert.equal(normalized.slots['heavy-worker'].invalidReason, 'v1_model_effort_must_be_paired');
  assert.equal(normalized.slots['heavy-worker'].model, null);
  assert.throws(
    () => resolveWorkerSlot(normalized, 'heavy-worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_config_invalid',
  );
  assert.equal(normalized.presets.length, 1);
  assert.equal(normalized.presets[0]!.id, 'custom-opus');
  assert.equal(normalized.presets[0]!.memoryScope, null);
  assert.equal(normalized.presets[0]!.inlinePeer, false);
  assert.ok(normalized.workerWarnings.some((w) => w.includes('v1_model_effort_must_be_paired')));
  assert.ok(normalized.workerWarnings.some((w) => w.includes('v1_preset_agy_only')));

  // 顶层损坏（含 JSON null）时必须沿用 previous 有效快照并附加告警，绝不静默恢复默认驱动
  const fallback = parseWorkersConfig({ schemaVersion: 99, revision: 10 }, { previous: normalized });
  assert.equal(fallback.revision, 4);
  assert.equal(fallback.slots.worker.model, 'gemini-4-carbon');
  assert.ok(fallback.workerWarnings.some((w) => w.includes('schemaVersion:99')));

  const customPrev = parseWorkersConfig({
    schemaVersion: 2,
    revision: 7,
    slots: {
      worker: { enabled: false },
      'heavy-worker': { adapter: 'codex-gpt' },
    },
  });
  const nullFallback = parseWorkersConfig(null, { previous: customPrev });
  assert.equal(nullFallback.revision, 7);
  assert.equal(nullFallback.slots.worker.enabled, false);
  assert.equal(nullFallback.slots['heavy-worker'].adapter, 'codex-gpt');
  assert.ok(nullFallback.workerWarnings.some((w) => w.includes('workers_config_corrupt:root_not_object')));
});

test('Rework 回归：codex-policy 对齐真实 TurnContext(via:ask_reply)、posts.kind=question 与 review_loop/salon_turn 持久性', () => {
  // 1. 标准 TurnContext 的 via:'ask_reply'（stage 为父阶段）必须强制隔离
  const viaAskReply = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_turn',
    via: 'ask_reply',
    runInput: { ephemeral: false, threadId: 'thr-parent' },
    caseConfig: { ephemeral: false },
  });
  assert.equal(viaAskReply.ephemeral, true);
  assert.equal(viaAskReply.forcedIsolated, true);
  assert.equal(viaAskReply.reason, 'forced_ask_reply');

  // 2. triggerPost.kind==='question' 的 solicit / ask_return / handover 绝不误判为 forced_ask_trigger
  const salonBlindSolicit = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_blind',
    triggerPost: {
      kind: 'question',
      payload: { kind: 'solicit', stage: 'salon_blind', independentReview: true },
    },
    caseConfig: { independentReview: true },
  });
  assert.equal(salonBlindSolicit.forcedIsolated, false);
  assert.equal(salonBlindSolicit.isBlindSeed, true);
  assert.equal(salonBlindSolicit.ephemeral, false);
  assert.equal(salonBlindSolicit.reason, 'salon_blind_seed');

  const consultNonBlindSolicit = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    triggerPost: {
      kind: 'question',
      payload: { kind: 'solicit', stage: 'consult', independentReview: false },
    },
    caseConfig: { independentReview: false, ephemeral: false },
  });
  assert.equal(consultNonBlindSolicit.forcedIsolated, false);
  assert.equal(consultNonBlindSolicit.ephemeral, false);
  assert.equal(consultNonBlindSolicit.reason, 'case_explicit_persistent');

  const consultAskReturn = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    via: 'ask_return',
    triggerPost: { kind: 'question', payload: { kind: 'ask_return' } },
    caseConfig: { independentReview: false, ephemeral: false },
  });
  assert.equal(consultAskReturn.forcedIsolated, false);
  assert.equal(consultAskReturn.ephemeral, false);

  // 仅 payload.kind==='ask' 才归为 forced_ask_trigger
  const realAskTrigger = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    triggerPost: { kind: 'question', payload: { kind: 'ask' } },
    caseConfig: { ephemeral: false },
  });
  assert.equal(realAskTrigger.forcedIsolated, true);
  assert.equal(realAskTrigger.ephemeral, true);
  assert.equal(realAskTrigger.reason, 'forced_ask_trigger');

  // 3. review_loop 作者 implement/rework 与公开 salon_turn 绝不受 caseConfig.independentReview:true 误杀
  for (const stage of ['implement', 'rework'] as const) {
    const authorTurn = resolveCodexEphemeralPolicy({
      adapter: 'codex-gpt',
      template: 'review_loop',
      stage,
      caseConfig: { independentReview: true },
    });
    assert.equal(authorTurn.forcedIsolated, false, stage);
    assert.equal(authorTurn.ephemeral, false, stage);
    assert.equal(authorTurn.reason, 'persistent_default', stage);
  }

  const publicSalonTurn = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_turn',
    caseConfig: { independentReview: true },
  });
  assert.equal(publicSalonTurn.forcedIsolated, false);
  assert.equal(publicSalonTurn.ephemeral, false);
  assert.equal(publicSalonTurn.reason, 'persistent_default');

  // 4. 征询帖 payload.independentReview:true 统一触发独立盲咨强制临时隔离（无持久 seed）
  const blindConsultByPost = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    triggerPost: { kind: 'question', payload: { kind: 'solicit', independentReview: true } },
    caseConfig: { ephemeral: false },
  });
  assert.equal(blindConsultByPost.isBlindSeed, false);
  assert.equal(blindConsultByPost.forcedIsolated, true);
  assert.equal(blindConsultByPost.suppressCaseThread, true);
  assert.equal(blindConsultByPost.suppressRunThread, true);
  assert.equal(blindConsultByPost.ephemeral, true);
  assert.equal(blindConsultByPost.reason, 'forced_independent_consult');

  const blindConsultRetryByPost = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    triggerPost: {
      kind: 'question',
      payload: { kind: 'solicit', independentReview: true, explicitReviewRetry: true },
    },
    caseConfig: { ephemeral: false },
  });
  assert.equal(blindConsultRetryByPost.forcedIsolated, true);
  assert.equal(blindConsultRetryByPost.ephemeral, true);
  assert.equal(blindConsultRetryByPost.reason, 'forced_independent_consult');
});

test('Wave 3：checkDriverCapabilityRequirements / narrowDriverCapabilities 与 recommendWorkerAlternatives 4 参能力交集过滤', () => {
  const cfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 8,
    driverPriority: ['hermes-acp', 'codex-gpt', 'agy-acp'],
    slots: {
      worker: { inlinePeer: false }, // 槽位级关闭 inlinePeer（即使 agy-acp 驱动支持）
    },
    presets: [
      { id: 'custom-hermes-peer', adapter: 'hermes-acp', inlinePeer: true },
      { id: 'custom-hermes-nopeer', adapter: 'hermes-acp', inlinePeer: false },
    ],
  });
  const allAvailable = { 'agy-acp': true, 'codex-gpt': true, 'hermes-acp': true };

  // 1. 保持旧 3 参 100% 行为兼容与 driverPriority 稳定排序
  assert.deepEqual(recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable), [
    'custom-hermes-peer',
    'custom-hermes-nopeer',
    'worker',
    'heavy-worker',
    'agy-expert',
  ]);

  // 2. supportsImages：仅保留 agy-acp 槽位；实探企图放宽 codex-gpt 必须被忽略；实探收窄 agy-acp 返回空数组
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { supportsImages: true },
      driverCapabilities: { 'codex-gpt': { supportsImages: true }, 'hermes-acp': { supportsImages: true } },
    }),
    ['worker', 'heavy-worker', 'agy-expert'],
  );
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { supportsImages: true },
      driverCapabilities: { 'agy-acp': { supportsImages: false } },
    }),
    [],
  );

  // 3. supportsWorktree / resumeSession 实探收窄过滤
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { supportsWorktree: true },
      driverCapabilities: { 'hermes-acp': { supportsWorktree: false } },
    }),
    ['worker', 'heavy-worker', 'agy-expert'],
  );
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'worker', allAvailable, {
      requiredCapabilities: { resumeSession: true },
      driverCapabilities: { 'agy-acp': { resumeSession: false } },
    }),
    ['custom-hermes-peer', 'custom-hermes-nopeer', 'gpt-expert'],
  );

  // 4. inlinePeer 同步校验槽位自身 w.inlinePeer === true 与驱动实探收窄
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { inlinePeer: true },
    }),
    ['custom-hermes-peer', 'heavy-worker', 'agy-expert'],
  );
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { inlinePeer: true },
      driverCapabilities: { 'hermes-acp': { inlinePeer: false } },
    }),
    ['heavy-worker', 'agy-expert'],
  );

  // 5. stop 与 memoryIsolation 冲突收窄校验（冲突归 null / 'none'，严禁放宽）
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { stop: 'protocol', memoryIsolation: 'session_rules' },
    }),
    ['custom-hermes-peer', 'custom-hermes-nopeer'],
  );
  assert.deepEqual(
    recommendWorkerAlternatives(cfg, 'gpt-expert', allAvailable, {
      requiredCapabilities: { stop: 'protocol', memoryIsolation: 'session_rules' },
      driverCapabilities: { 'hermes-acp': { stop: 'process' }, 'agy-acp': { stop: 'protocol', memoryIsolation: 'session_rules' } },
    }),
    [],
  );

  // 6. checkDriverCapabilityRequirements / narrowDriverCapabilities 纯函数直接断言
  const narrowed = narrowDriverCapabilities(cfg.slots['gpt-expert'].capabilities, {
    supportsImages: true,
    resumeSession: false,
    stop: 'process',
    memoryIsolation: 'session_rules',
  });
  assert.equal(narrowed.supportsImages, false);
  assert.equal(narrowed.resumeSession, false);
  assert.equal(narrowed.stop, null);
  assert.equal(narrowed.memoryIsolation, 'none');
  assert.equal(narrowed.defaultMemoryScope, null);
  assert.deepEqual(
    checkDriverCapabilityRequirements(narrowed, {
      inlinePeer: true,
      resumeSession: true,
      supportsImages: true,
      supportsWorktree: true,
      stop: 'external',
      memoryIsolation: 'session_rules',
    }),
    ['inlinePeer', 'resumeSession', 'supportsImages', 'stop:external', 'memoryIsolation:session_rules'],
  );
});
