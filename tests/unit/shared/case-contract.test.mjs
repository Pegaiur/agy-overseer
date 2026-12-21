// tests/unit/shared/case-contract.test.mjs — workers v2 配置/改绑/快照、四模板与成员归一化、五动作校验与跨入口幂等意图测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_ACTIONS,
  CASE_TEMPLATE_DEFAULTS,
  buildCanonicalIntentForIdempotency,
  getCaseTemplateDefaults,
  normalizeCaseMembers,
  normalizeDispatchToCaseStart,
  parseCaseInput,
} from '../../../src/shared/case.mjs';
import { ERROR_CODES, parseInput } from '../../../src/shared/contract.mjs';
import { DRIVER_STOP_MODES } from '../../../src/shared/primitives.mjs';
import {
  DEFAULT_DRIVER_PRIORITY,
  REGISTERED_DRIVERS,
  WORKERS_SCHEMA_VERSION,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  getDriverCapabilities,
  isValidWorkerModelSlug,
  makeExecutionSnapshot,
  normalizeWorkersConfigToV2,
  parseExecutionSnapshot,
  parseWorkersConfig,
  parseWorkersConfigV2,
  projectPublicWorkersCatalog,
  resolveEffectiveDriverPriority,
  sortWorkersByDriverPriority,
  validateDriverPriority,
} from '../../../src/shared/workers.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('workers v2：三驱动静态能力、model slug 矩阵、v1 兼容归一化、预设校验与快照往返', () => {
  assert.equal(WORKERS_SCHEMA_VERSION, 1);
  assert.equal(WORKERS_V2_SCHEMA_VERSION, 2);
  assert.deepEqual(REGISTERED_DRIVERS, ['agy-acp', 'codex-gpt', 'hermes-acp']);

  for (const drv of REGISTERED_DRIVERS) {
    assert.ok(DRIVER_STOP_MODES.includes(getDriverCapabilities(drv)?.stop));
  }
  assert.equal(getDriverCapabilities('agy-acp')?.stop, 'process');
  assert.equal(getDriverCapabilities('agy-acp')?.inlinePeer, true);
  assert.equal(getDriverCapabilities('codex-gpt')?.stop, 'external');
  assert.equal(getDriverCapabilities('codex-gpt')?.inlinePeer, false);
  assert.equal(getDriverCapabilities('hermes-acp')?.stop, 'protocol');
  assert.equal(getDriverCapabilities('hermes-acp')?.inlinePeer, true);
  assert.equal(getDriverCapabilities('hermes-acp')?.memoryIsolation, 'session_rules');
  assert.equal(getDriverCapabilities('hermes-acp')?.defaultMemoryScope, 'case');
  assert.equal(getDriverCapabilities('unknown-driver'), null);

  for (const validSlug of [
    'deepseek:deepseek-flash',
    'deepseek:deepseek-v4-pro',
    'gemini:gemini-3.1-pro-preview',
    'openrouter:anthropic/claude-3.5-sonnet',
    'gemini-helium',
    'claude-opus-5-5',
    'ab',
    'a'.repeat(128),
  ]) {
    assert.equal(isValidWorkerModelSlug(validSlug), true, validSlug);
  }
  for (const invalidSlug of [
    ':foo', 'foo:', 'foo::bar', 'foo:/bar', 'foo//bar', 'a..b', 'foo/..bar',
    'foo bar', 'foo\nbar', 'foo\x00bar', 'a', 'a'.repeat(129), '', null, 123,
  ]) {
    assert.equal(isValidWorkerModelSlug(invalidSlug), false, String(invalidSlug));
  }

  // v1→v2 内存归一化与版本限制
  assert.throws(() => parseWorkersConfig({ schemaVersion: 2, revision: 1 }, { allowV2: false }));
  assert.throws(() => parseWorkersConfig({ schemaVersion: 3, revision: 1 }));
  assert.equal(parseWorkersConfig({ schemaVersion: 2, revision: 1 }).schemaVersion, 2);
  const v1Raw = {
    schemaVersion: 1,
    revision: 3,
    slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } },
    presets: [{ id: 'custom-opus', adapter: 'agy-acp', model: 'claude-opus-5-5', effort: 'xhigh' }],
  };
  const normFromV1 = normalizeWorkersConfigToV2(v1Raw);
  assert.equal(normFromV1.schemaVersion, 2);
  assert.equal(normFromV1.presets[0].memoryScope, null);
  assert.equal(normFromV1.presets[0].inlinePeer, false);
  assert.deepEqual(parseWorkersConfig(v1Raw, { allowV2: true }), normFromV1);

  const v2Cfg = parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 5,
    slots: { worker: { inlinePeer: true } },
    presets: [
      { id: 'custom-gpt', adapter: 'codex-gpt', label: 'GPT 自定义' },
      { id: 'custom-hermes', adapter: 'hermes-acp', label: 'Hermes 顾问' },
      { id: 'custom-hermes-proj', adapter: 'hermes-acp', model: 'hermes-3', effort: 'turbo', memoryScope: 'project', inlinePeer: true },
      { id: 'custom-acp-min', adapter: 'agy-acp' },
    ],
  });
  assert.equal(v2Cfg.presets[0].model, null);
  assert.equal(v2Cfg.presets[0].effort, null);
  assert.equal(v2Cfg.presets[1].memoryScope, 'case');
  assert.equal(v2Cfg.presets[1].inlinePeer, false);
  assert.equal(v2Cfg.presets[2].memoryScope, 'project');
  assert.equal(v2Cfg.presets[2].inlinePeer, true);
  assert.equal(v2Cfg.presets[3].model, null);
  assert.equal(v2Cfg.presets[3].effort, null);

  for (const badCfg of [
    { schemaVersion: 2, revision: 1, presets: [{ id: 'custom-gpt-bad', adapter: 'codex-gpt', inlinePeer: true }] },
    { schemaVersion: 2, revision: 1, slots: { 'gpt-expert': { inlinePeer: true } } },
    { schemaVersion: 2, revision: 1, presets: [{ id: 'custom-x', adapter: 'unknown-cli' }] },
    { schemaVersion: 2, revision: 1, presets: [{ id: 'custom-h', adapter: 'hermes-acp', memoryScope: 'global' }] },
    { schemaVersion: 2, revision: 1, slots: { worker: { model: null } } },
    { schemaVersion: 2, revision: 1, slots: { 'agy-expert': { effort: null } } },
  ]) {
    assert.throws(() => parseWorkersConfigV2(badCfg), JSON.stringify(badCfg));
  }
  assert.equal(
    parseWorkersConfigV2({ schemaVersion: 2, revision: 1, presets: [{ id: 'custom-acp-null', adapter: 'agy-acp', model: null, effort: null }] }).presets[0].model,
    null,
  );

  const reg = buildEffectiveWorkerRegistry(v2Cfg);
  assert.equal(reg.schemaVersion, 2);
  assert.equal(reg.byId.worker.inlinePeer, true);
  assert.equal(reg.byId['custom-hermes'].role, 'hermes');
  assert.equal(reg.byId['custom-hermes'].memoryScope, 'case');
  assert.equal(reg.byId['custom-hermes'].capabilities.stop, 'protocol');
  assert.equal(reg.byId['custom-gpt'].role, 'gpt');

  const catalogDefault = projectPublicWorkersCatalog(reg);
  assert.equal(catalogDefault.workers.find((w) => w.id === 'custom-hermes').available, false);
  assert.equal(catalogDefault.workers.find((w) => w.id === 'custom-hermes').memoryScope, 'case');
  const catalogAvail = projectPublicWorkersCatalog(reg, { codexAvailable: false, hermesAvailable: true });
  assert.equal(catalogAvail.workers.find((w) => w.id === 'gpt-expert').available, false);
  assert.equal(catalogAvail.workers.find((w) => w.id === 'custom-hermes').available, true);

  // 快照往返（含 long hermesHome <= 4096）与伪造拒绝
  const longHome = `C:\\${'a'.repeat(300)}\\hermes`;
  const hSnap = makeExecutionSnapshot(reg.byId['custom-hermes-proj'], reg.revision, {
    requested: { model: 'hermes-3', effort: 'turbo', memoryScope: 'project', inlinePeer: true },
    observed: { model: null, effort: null, sessionId: 'hs-1', hermesHome: longHome },
  });
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(hSnap)), hSnap);
  assert.equal(hSnap.observed.model, null);
  assert.equal(hSnap.requested.inlinePeer, true);
  assert.equal(parseExecutionSnapshot(JSON.stringify(hSnap))?.observed?.hermesHome, longHome);
  assert.throws(() => makeExecutionSnapshot(reg.byId['custom-hermes-proj'], reg.revision, {
    observed: { hermesHome: `C:\\${'b'.repeat(4100)}` },
  }));

  const gSnap = makeExecutionSnapshot(reg.byId['custom-gpt'], reg.revision);
  const aSnap = makeExecutionSnapshot(reg.byId['custom-acp-min'], reg.revision);
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(gSnap)), gSnap);
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(aSnap)), aSnap);
  assert.equal(parseExecutionSnapshot({ ...hSnap, adapter: 'agy-acp' }), null);
  assert.equal(parseExecutionSnapshot({ ...hSnap, role: 'acp' }), null);
  assert.equal(parseExecutionSnapshot({ ...gSnap, workerId: 'unknown-slot' }), null);
  assert.deepEqual(parseExecutionSnapshot({ ...gSnap, workerId: 'worker' }), { ...gSnap, workerId: 'worker' });
});

test('workers v2：内置 4 槽位改绑 3 驱动、driverPriority 校验补齐与稳定排序', () => {
  assert.deepEqual(DEFAULT_DRIVER_PRIORITY, ['agy-acp', 'codex-gpt', 'hermes-acp']);
  assert.deepEqual(resolveEffectiveDriverPriority(['hermes-acp']), ['hermes-acp', 'agy-acp', 'codex-gpt']);
  assert.deepEqual(validateDriverPriority(['codex-gpt', 'hermes-acp']), ['codex-gpt', 'hermes-acp']);

  for (const badPrio of [[], ['agy-acp', 'agy-acp'], ['unknown'], 'agy-acp', ['agy-acp', 'codex-gpt', 'hermes-acp', 'extra']]) {
    assert.throws(() => parseWorkersConfigV2({ schemaVersion: 2, revision: 1, driverPriority: badPrio }));
  }
  assert.throws(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, driverPriority: ['hermes-acp'] }, { allowV2: false }));
  assert.throws(() => parseWorkersConfigV2({ schemaVersion: 2, revision: 1, slots: { 'gpt-expert': { adapter: 'agy-acp' } } }));
  assert.throws(() => parseWorkersConfigV2({ schemaVersion: 2, revision: 1, slots: { worker: { adapter: 'codex-gpt', inlinePeer: true } } }));
  assert.throws(() => parseWorkersConfigV2({ schemaVersion: 2, revision: 1, slots: { worker: { adapter: 'invalid-drv' } } }));

  const cfg = parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 9,
    driverPriority: ['hermes-acp', 'codex-gpt'],
    slots: {
      worker: { adapter: 'hermes-acp' },
      'heavy-worker': { adapter: 'codex-gpt' },
      'agy-expert': { adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high' },
      'gpt-expert': { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh', label: 'AGY 专家复核', purposeHint: 'independent_review' },
    },
    presets: [
      { id: 'custom-h1', adapter: 'hermes-acp' },
      { id: 'custom-g1', adapter: 'codex-gpt' },
    ],
  });
  const reg = buildEffectiveWorkerRegistry(cfg);
  assert.deepEqual(reg.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);
  assert.deepEqual(reg.workers.map((w) => w.id), ['worker', 'custom-h1', 'heavy-worker', 'custom-g1', 'agy-expert', 'gpt-expert']);

  assert.equal(reg.byId.worker.role, 'hermes');
  assert.equal(reg.byId.worker.model, null);
  assert.equal(reg.byId.worker.effort, null);
  assert.equal(reg.byId.worker.mode, null);
  assert.equal(reg.byId.worker.memoryScope, 'case');
  assert.equal(reg.byId.worker.inlinePeer, true);

  assert.equal(reg.byId['heavy-worker'].role, 'gpt');
  assert.equal(reg.byId['heavy-worker'].model, null);
  assert.equal(reg.byId['heavy-worker'].effort, null);
  assert.equal(reg.byId['heavy-worker'].mode, null);
  assert.equal(reg.byId['heavy-worker'].inlinePeer, false);

  assert.equal(reg.byId['gpt-expert'].role, 'acp');
  assert.equal(reg.byId['gpt-expert'].model, 'gemini-4-neon');
  assert.equal(reg.byId['gpt-expert'].effort, 'xhigh');
  assert.equal(reg.byId['gpt-expert'].mode, 'auto');
  assert.equal(reg.byId['gpt-expert'].label, 'AGY 专家复核');
  assert.equal(reg.byId['gpt-expert'].inlinePeer, false);

  for (const slotId of ['worker', 'heavy-worker', 'gpt-expert']) {
    const snap = makeExecutionSnapshot(reg.byId[slotId], reg.revision);
    assert.deepEqual(parseExecutionSnapshot(JSON.stringify(snap)), snap);
  }

  const pub = projectPublicWorkersCatalog(reg, { codexAvailable: true, hermesAvailable: false });
  assert.deepEqual(pub.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);
  assert.deepEqual(pub.workers.map((w) => w.id), ['worker', 'custom-h1', 'heavy-worker', 'custom-g1', 'agy-expert', 'gpt-expert']);
  assert.equal(pub.workers[0].available, false);
  assert.equal(sortWorkersByDriverPriority([{ adapter: 'agy-acp', n: 1 }, { adapter: 'hermes-acp', n: 2 }], ['hermes-acp']).map((x) => x.n).join(','), '2,1');
});

test('case.mjs：四模板默认额度、成员名册权限归一化与五动作校验（拒退役档位与 salon 入口）', () => {
  assert.deepEqual(CASE_ACTIONS, ['start', 'pause', 'resume', 'close', 'release']);
  assert.equal(CASE_TEMPLATE_DEFAULTS.single.maxRuns, 1);
  assert.equal(CASE_TEMPLATE_DEFAULTS.single.peerMode, 'end_turn');
  assert.equal(CASE_TEMPLATE_DEFAULTS.consult.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.review_loop.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.salon.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.review_loop.maxReworks, 0);
  assert.equal(getCaseTemplateDefaults('review_loop').independentReview, true);
  assert.equal(getCaseTemplateDefaults('salon').startMode, 'blind_parallel');

  const rlMembers = normalizeCaseMembers(
    [
      { id: 'author', profile: 'worker' },
      { id: 'rev1', profile: 'gpt-expert' },
      { id: 'rev2', profile: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'run' },
    ],
    { template: 'review_loop' },
  );
  assert.equal(rlMembers[0].role, 'author');
  assert.equal(rlMembers[0].access, 'write');
  assert.equal(rlMembers[1].role, 'reviewer');
  assert.equal(rlMembers[1].access, 'read');
  assert.deepEqual(rlMembers[0].canAsk, []);
  assert.deepEqual(rlMembers[1].canAsk, []);

  const salonMembers = normalizeCaseMembers(
    [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
    { template: 'salon' },
  );
  assert.deepEqual(salonMembers[0].canAsk, ['b']);
  assert.deepEqual(salonMembers[1].canAsk, ['a']);
  assert.throws(() => normalizeCaseMembers([{ id: 'a', profile: 'worker', canAsk: ['a'] }, { id: 'b', profile: 'gpt-expert' }], { template: 'salon' }));
  assert.throws(() => normalizeCaseMembers([{ id: 'a', profile: 'worker', canAsk: ['ghost'] }, { id: 'b', profile: 'gpt-expert' }], { template: 'salon' }));

  const startCase = parseCaseInput({
    action: 'start',
    requestId: 'req-case-1',
    template: 'review_loop',
    projectPath: 'W:\\repo',
    brief: '完成重构与独立盲审',
    members: [{ id: 'author', profile: 'worker' }, { id: 'rev', profile: 'gpt-expert' }],
    workspace: { mode: 'worktree', scope: ['src/core'] },
  });
  assert.equal(startCase.maxReworks, 0);
  assert.equal(startCase.independentReview, true);
  assert.deepEqual(startCase.workspace.scope, ['src/core']);

  assert.equal(
    parseInput('case', {
      action: 'start',
      requestId: 'case-wrk-ok',
      template: 'salon',
      projectId: 'dev',
      brief: 'Worker Case 校验',
      members: [
        { id: 'heavy', alias: 'Heavy', profile: 'heavy-worker' },
        { id: 'gpt', alias: 'GPT', profile: 'gpt-expert' },
      ],
    }).members[0].profile,
    'heavy-worker',
  );
  assert.equal(
    parseInput('case', {
      action: 'start',
      requestId: 'case-sm-ok',
      template: 'consult',
      projectId: 'dev',
      brief: '参考来源',
      members: [{ id: 'm1', profile: 'gpt-expert' }],
      sourceRunId: 'run-1',
      sourceMode: 'changes',
    }).sourceMode,
    'changes',
  );

  for (const retiredProfile of ['gpt', 'helium-high', 'neon-xhigh', 'helium-medium', 'hydrogen-high']) {
    throwsContractError(
      () => parseInput('case', {
        action: 'start',
        requestId: `case-${retiredProfile}-bad`,
        template: 'salon',
        projectId: 'dev',
        brief: '已退役档位应拒绝',
        members: [{ id: 'a', alias: 'Alpha', profile: retiredProfile }, { id: 'b', alias: 'Beta', profile: 'gpt-expert' }],
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }
  throwsContractError(() => parseInput('salon', { action: 'start' }), ERROR_CODES.UNSUPPORTED);
  throwsContractError(
    () => parseInput('case', {
      action: 'start',
      requestId: 'salon.forged',
      template: 'salon',
      projectId: 'dev',
      brief: 'x',
      members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => parseCaseInput({
      action: 'start',
      requestId: 'req-bad-reuse',
      template: 'single',
      brief: 'reuse 缺少 workspaceId',
      members: [{ profile: 'worker' }],
      workspace: { mode: 'reuse' },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  assert.equal(parseCaseInput({ action: 'pause', requestId: 'rq-p', caseId: 'c1', expectedRevision: 1, reason: '人工检查' }).action, 'pause');
  const resume = parseCaseInput({ action: 'resume', requestId: 'rq-r', caseId: 'c1', expectedRevision: 2, next: 'rework', extraRuns: 2, message: '按 R1 返工' });
  assert.equal(resume.next, 'rework');
  assert.equal(resume.extraRuns, 2);

  // case.resume 保留 next === undefined 省略语义，canonicalIntent 区分省略与显式 'continue'
  const resumeOmitted = parseCaseInput({ action: 'resume', requestId: 'rq-r-omit', caseId: 'c1', expectedRevision: 2, message: '继续' });
  assert.equal(Object.hasOwn(resumeOmitted, 'next'), false);
  assert.equal(resumeOmitted.next, undefined);
  assert.deepEqual(parseCaseInput(resumeOmitted), resumeOmitted);

  const intentResumeOmitted = buildCanonicalIntentForIdempotency({ action: 'resume', requestId: 'rq-r-diff', caseId: 'c1', expectedRevision: 2, message: '继续' });
  const intentResumeContinue = buildCanonicalIntentForIdempotency({ action: 'resume', requestId: 'rq-r-diff', caseId: 'c1', expectedRevision: 2, message: '继续', next: 'continue' });
  assert.equal(Object.hasOwn(intentResumeOmitted.intent, 'next'), false);
  assert.equal(intentResumeContinue.intent.next, 'continue');
  assert.notEqual(intentResumeOmitted.canonical, intentResumeContinue.canonical);

  // salonEnd 与 maxRounds 仅在 template='salon' 下接受，且进入 canonicalIntent
  const salonCfg = parseCaseInput({
    action: 'start',
    requestId: 'rq-salon-cfg',
    template: 'salon',
    projectId: 'dev',
    brief: '圆桌配置',
    salonEnd: 'unanimous',
    maxRounds: 4,
    members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
  });
  assert.equal(salonCfg.salonEnd, 'unanimous');
  assert.equal(salonCfg.maxRounds, 4);
  const salonIntentA = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-salon-cfg',
    template: 'salon',
    projectId: 'dev',
    brief: '圆桌配置',
    salonEnd: 'unanimous',
    maxRounds: 4,
    members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
  });
  const salonIntentB = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-salon-cfg',
    template: 'salon',
    projectId: 'dev',
    brief: '圆桌配置',
    salonEnd: 'explicit',
    maxRounds: 4,
    members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
  });
  assert.notEqual(salonIntentA.canonical, salonIntentB.canonical);
  throwsContractError(
    () => parseCaseInput({
      action: 'start',
      requestId: 'rq-non-salon',
      template: 'consult',
      brief: '非圆桌禁止 salonEnd',
      salonEnd: 'explicit',
      members: [{ id: 'a', profile: 'gpt-expert' }],
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => parseCaseInput({
      action: 'start',
      requestId: 'rq-salon-max-bad',
      template: 'salon',
      brief: '越界 maxRounds',
      maxRounds: 33,
      members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  const close = parseCaseInput({ action: 'close', requestId: 'rq-c', caseId: 'c1', expectedRevision: 3, acceptVersion: 12, reviewId: 'run-r1', summary: '盲审通过' });
  assert.equal(close.acceptVersion, 12);
  assert.equal(close.reviewId, 'run-r1');
  assert.equal(
    parseCaseInput({ action: 'release', requestId: 'rq-rel', caseId: 'c1', expectedRevision: 4, runId: 'run-u1', confirmedStopped: true, note: '已确认退出' }).confirmedStopped,
    true,
  );
});

test('case.mjs：dispatch 与 case.start(single) 统一规范化、inlinePeer 三态指纹与目标/标题先校验后剥离', () => {
  const dispatchNorm = normalizeDispatchToCaseStart({
    requestId: 'rq-uni',
    projectPath: 'W:\\repo',
    purpose: 'implement',
    prompt: '修复边界 Bug',
    isolation: 'worktree',
    scope: ['src/a.mjs'],
  });
  assert.equal(dispatchNorm.template, 'single');
  assert.equal(dispatchNorm.maxRuns, 1);
  assert.equal(dispatchNorm.peerMode, 'end_turn');
  assert.equal(dispatchNorm.members[0].inlinePeer, false);
  assert.equal(
    parseCaseInput({ action: 'start', requestId: 'rq-single-default', template: 'single', brief: '单任务', members: [{ profile: 'worker' }] }).members[0].inlinePeer,
    false,
  );

  // inlinePeer 三态（省略/null -> null、true、false）
  const triMembers = normalizeCaseMembers(
    [
      { id: 'def', profile: 'worker' },
      { id: 'on', profile: 'worker', inlinePeer: true },
      { id: 'off', profile: 'worker', inlinePeer: false },
      { id: 'nil', profile: 'worker', inlinePeer: null },
    ],
    { template: 'consult' },
  );
  assert.deepEqual(triMembers.map((m) => m.inlinePeer), [null, true, false, null]);
  const startTri = parseCaseInput({
    action: 'start',
    requestId: 'rq-tri',
    template: 'consult',
    brief: 'tri-state',
    members: [{ id: 'm1', profile: 'worker' }, { id: 'm2', profile: 'worker', inlinePeer: false }],
  });
  assert.equal(startTri.peerMode, 'inline');
  assert.deepEqual(parseCaseInput(startTri), startTri);

  // dispatch 与 case.start(single) 幂等意图等价，且保持 "inlinePeer":false 历史兼容
  const intentFromDispatch = buildCanonicalIntentForIdempotency({
    requestId: 'rq-uni',
    projectPath: 'W:\\repo',
    purpose: 'implement',
    prompt: '修复边界 Bug',
    isolation: 'worktree',
    scope: ['src/a.mjs'],
    actor: { subject: 'app-a', conversationId: 'conv-1' },
    waitMs: 10000,
    projection: 'compact',
    title: '展示标题 A',
  });
  const intentFromCase = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-uni',
    template: 'single',
    projectPath: 'W:\\repo',
    brief: '修复边界 Bug',
    members: [{ profile: 'worker', alias: '自定义别名' }],
    workspace: { mode: 'worktree', scope: ['src/a.mjs'] },
    actorSubject: 'app-b',
    conversationId: 'conv-2',
    waitTimeoutMs: 60000,
    display: { compact: true },
    title: '展示标题 B',
  });
  assert.equal(intentFromDispatch.canonical, intentFromCase.canonical);
  assert.equal(intentFromDispatch.canonical.includes('"inlinePeer":false'), true);
  assert.notEqual(
    intentFromDispatch.canonical,
    buildCanonicalIntentForIdempotency({
      requestId: 'rq-uni',
      projectPath: 'W:\\repo',
      purpose: 'implement',
      prompt: '改成另一个任务',
      isolation: 'worktree',
      scope: ['src/a.mjs'],
    }).canonical,
  );

  // 多成员模板（consult/review_loop/salon）严格区分 null / true / false 指纹
  for (const tpl of ['consult', 'review_loop', 'salon']) {
    const baseMembers = tpl === 'consult' ? [{ id: 'm1', profile: 'worker' }] : [{ id: 'm1', profile: 'worker' }, { id: 'm2', profile: 'worker' }];
    const iNull = buildCanonicalIntentForIdempotency({ action: 'start', requestId: `rq-${tpl}`, template: tpl, projectPath: 'W:\\repo', brief: 'tri', members: baseMembers });
    const iTrue = buildCanonicalIntentForIdempotency({ action: 'start', requestId: `rq-${tpl}`, template: tpl, projectPath: 'W:\\repo', brief: 'tri', members: [{ ...baseMembers[0], inlinePeer: true }, ...baseMembers.slice(1)] });
    const iFalse = buildCanonicalIntentForIdempotency({ action: 'start', requestId: `rq-${tpl}`, template: tpl, projectPath: 'W:\\repo', brief: 'tri', members: [{ ...baseMembers[0], inlinePeer: false }, ...baseMembers.slice(1)] });
    assert.ok(iNull.canonical.includes('"inlinePeer":null'));
    assert.ok(iTrue.canonical.includes('"inlinePeer":true'));
    assert.ok(iFalse.canonical.includes('"inlinePeer":false'));
    assert.notEqual(iNull.canonical, iTrue.canonical);
    assert.notEqual(iNull.canonical, iFalse.canonical);
    assert.notEqual(iTrue.canonical, iFalse.canonical);
  }

  // 先全量校验 title / projectPath / projectId 再从 canonical intent 剥离
  for (const bad of [
    { action: 'start', requestId: 'rq-bad-title', template: 'single', projectPath: 'W:\\repo', title: '   ', brief: '空标题', members: [{ profile: 'worker' }] },
    { action: 'start', requestId: 'rq-both-target', template: 'single', projectPath: 'W:\\repo', projectId: 'proj-1', brief: '互斥', members: [{ profile: 'worker' }] },
    { requestId: 'rq-unc-target', projectPath: '\\\\server\\share\\repo', purpose: 'implement', prompt: 'UNC' },
  ]) {
    throwsContractError(() => buildCanonicalIntentForIdempotency(bad), ERROR_CODES.INVALID_INPUT);
  }
  const validIdemp = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-keep-norm',
    template: 'single',
    projectId: 'proj-ok',
    title: '保留在 normalized 中的标题',
    brief: '合法任务',
    members: [{ profile: 'worker' }],
  });
  assert.equal(validIdemp.normalized.projectId, 'proj-ok');
  assert.equal(validIdemp.normalized.title, '保留在 normalized 中的标题');
  assert.equal(Object.hasOwn(validIdemp.intent, 'projectId'), false);
  assert.equal(Object.hasOwn(validIdemp.intent, 'title'), false);
});
