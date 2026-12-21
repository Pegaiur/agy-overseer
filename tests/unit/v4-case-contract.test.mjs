// tests/unit/v4-case-contract.test.mjs — Batch 1 v4 共享契约单元测试（primitives / workers v2 / case / peer）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACTIVE_RUN_STATUSES,
  CASE_PURPOSES,
  CASE_STATES,
  CASE_TEMPLATES,
  DRIVER_STOP_MODES,
  MEMORY_SCOPES,
  OVERSEER_VERSION,
  POST_KINDS,
  SUPPORTED_PROTOCOL_VERSIONS,
  TERMINAL_RUN_STATUSES,
  isActiveRunStatus,
  isTerminalRunStatus,
} from '../../src/shared/primitives.mjs';
import {
  DEFAULT_DRIVER_PRIORITY,
  REGISTERED_DRIVERS,
  WORKERS_SCHEMA_VERSION,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  getDriverCapabilities,
  isValidMemoryScope,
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
} from '../../src/shared/workers.mjs';
import {
  CASE_ACTIONS,
  CASE_TEMPLATE_DEFAULTS,
  MAX_CASE_BRIEF_LEN,
  MAX_CASE_MESSAGE_LEN,
  MAX_CASE_NOTE_LEN,
  buildCanonicalIntentForIdempotency,
  getCaseTemplateDefaults,
  normalizeCaseMembers,
  normalizeDispatchToCaseStart,
  parseCaseInput,
} from '../../src/shared/case.mjs';
import {
  PEER_MAX_DEPTH,
  canAsk,
  canHandover,
  checkPeerActionDepth,
  classifyReviewVerdict,
  computeActionBudgetCost,
  createOvsrActionScanner,
  getPeerCallDepth,
  isPeerDepthAllowed,
  parseOvsrAction,
} from '../../src/shared/peer.mjs';
import {
  ADAPTERS,
  ContractError,
  ERROR_CODES,
  NEXT_HINTS,
  RUN_STATUSES,
  SUBMIT_WAIT_RESULT_SCHEMA,
  TERMINAL_RUN_STATUSES as CONTRACT_TERMINAL_RUN_STATUSES,
  TOOL_DEFS,
  WAIT_RESULT_SCHEMA,
} from '../../src/shared/contract.mjs';
import { PURPOSES } from '../../src/shared/validation.mjs';
import { buildMcpErrorResultBranch } from '../../src/shared/wait-schema.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('1. primitives.mjs：OVERSEER_VERSION 与 package.json 一致，导出 v4 五组冻结枚举，零工具名泄漏', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(OVERSEER_VERSION, pkg.version);
  assert.deepEqual(CASE_STATES, ['running', 'waiting', 'closed']);
  assert.deepEqual(CASE_TEMPLATES, ['single', 'consult', 'review_loop', 'salon']);
  assert.deepEqual(POST_KINDS, ['control', 'delivery', 'solicit', 'reply', 'ask', 'handover', 'broadcast']);
  assert.deepEqual(MEMORY_SCOPES, ['run', 'case', 'project', 'worker']);
  assert.deepEqual(DRIVER_STOP_MODES, ['process', 'protocol', 'external']);

  assert.equal(Object.isFrozen(CASE_STATES), true);
  assert.equal(Object.isFrozen(CASE_TEMPLATES), true);
  assert.equal(Object.isFrozen(POST_KINDS), true);
  assert.equal(Object.isFrozen(MEMORY_SCOPES), true);
  assert.equal(Object.isFrozen(DRIVER_STOP_MODES), true);

  // 确保共享基础模块不含任何后端工具名（防泄漏至 board.html）与 node:* 依赖
  for (const rel of [
    'src/shared/primitives.mjs',
    'src/shared/workers.mjs',
    'src/shared/case.mjs',
    'src/shared/peer.mjs',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\boverseer_[a-z_]+\b/.test(src), false, `${rel} 不得包含 overseer_* 工具名`);
    assert.equal(/['"]node:[^'"]+['"]/.test(src), false, `${rel} 必须保持零 node:* 依赖`);
  }
});

test('2. workers.mjs v2：兼容 v1 内存归一化、注册表三驱动、可选 model/effort、memoryScope/inlinePeer 与能力声明', () => {
  assert.equal(WORKERS_SCHEMA_VERSION, 1);
  assert.equal(WORKERS_V2_SCHEMA_VERSION, 2);
  assert.deepEqual(REGISTERED_DRIVERS, ['agy-acp', 'codex-gpt', 'hermes-acp']);

  // 静态能力声明（并核验 stop 值严格落在 primitives.DRIVER_STOP_MODES 内、workers.mjs 保持零导入纯叶）
  assert.equal(/^\s*(?:import|export)\s+.*\bfrom\s+['"]/m.test(fs.readFileSync(path.join(REPO_ROOT, 'src/shared/workers.mjs'), 'utf8')), false);
  for (const drv of REGISTERED_DRIVERS) {
    assert.ok(DRIVER_STOP_MODES.includes(getDriverCapabilities(drv)?.stop));
  }
  assert.deepEqual(getDriverCapabilities('agy-acp')?.stop, 'process');
  assert.equal(getDriverCapabilities('agy-acp')?.inlinePeer, true);
  assert.equal(getDriverCapabilities('codex-gpt')?.stop, 'external');
  assert.equal(getDriverCapabilities('codex-gpt')?.inlinePeer, false);
  assert.equal(getDriverCapabilities('hermes-acp')?.stop, 'protocol');
  assert.equal(getDriverCapabilities('hermes-acp')?.inlinePeer, true);
  assert.equal(getDriverCapabilities('hermes-acp')?.memoryIsolation, 'session_rules');
  assert.equal(getDriverCapabilities('hermes-acp')?.defaultMemoryScope, 'case');
  assert.equal(getDriverCapabilities('unknown-driver'), null);

  // H2 模型 slug 合法与非法矩阵（支持 provider:model 与 provider:org/model，拒绝各类异常格式）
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
    assert.equal(isValidWorkerModelSlug(validSlug), true, `合法 model slug 应放行：${validSlug}`);
  }
  for (const invalidSlug of [
    ':foo',
    'foo:',
    'foo::bar',
    'foo:/bar',
    'foo//bar',
    'a..b',
    'foo/..bar',
    'foo bar',
    'foo\nbar',
    'foo\x00bar',
    'a',
    'a'.repeat(129),
    '',
    null,
    123,
  ]) {
    assert.equal(isValidWorkerModelSlug(invalidSlug), false, `非法 model slug 应拒绝：${String(invalidSlug)}`);
  }

  // 默认 parseWorkersConfig 同时接受 v1 与 v2（内存归一化 v1→v2）；显式 allowV2: false 拒绝 v2；未知版本一律拒绝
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

  // v2 完整特性：custom-* 支持 codex-gpt 与 hermes-acp、model/effort 可选、Hermes 默认 memoryScope='case'
  const v2Cfg = parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 5,
    slots: {
      worker: { inlinePeer: true },
    },
    presets: [
      { id: 'custom-gpt', adapter: 'codex-gpt', label: 'GPT 自定义' },
      { id: 'custom-hermes', adapter: 'hermes-acp', label: 'Hermes 顾问' },
      { id: 'custom-hermes-proj', adapter: 'hermes-acp', model: 'hermes-3', effort: 'turbo', memoryScope: 'project', inlinePeer: true },
      { id: 'custom-acp-min', adapter: 'agy-acp' },
    ],
  });
  assert.equal(v2Cfg.schemaVersion, 2);
  assert.equal(v2Cfg.presets[0].model, null);
  assert.equal(v2Cfg.presets[0].effort, null);
  assert.equal(v2Cfg.presets[1].memoryScope, 'case');
  assert.equal(v2Cfg.presets[1].inlinePeer, false);
  assert.equal(v2Cfg.presets[2].memoryScope, 'project');
  assert.equal(v2Cfg.presets[2].inlinePeer, true);
  assert.equal(v2Cfg.presets[3].model, null);
  assert.equal(v2Cfg.presets[3].effort, null);

  // 不支持 inlinePeer 的驱动应拒绝 inlinePeer: true
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-gpt-bad', adapter: 'codex-gpt', inlinePeer: true }],
  }));
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { 'gpt-expert': { inlinePeer: true } },
  }));
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-x', adapter: 'unknown-cli' }],
  }));
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-h', adapter: 'hermes-acp', memoryScope: 'global' }],
  }));

  // 生效注册表与公开目录（Hermes 默认 available: false 诚实披露）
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

  // 快照生成与 requested/observed 往返（含 null 未观察到）
  const hSnap = makeExecutionSnapshot(reg.byId['custom-hermes-proj'], reg.revision, {
    requested: { model: 'hermes-3', effort: 'turbo', memoryScope: 'project', inlinePeer: true },
    observed: { model: null, effort: null, sessionId: 'hs-1', hermesHome: 'data/hermes/p1' },
  });
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(hSnap)), hSnap);
  assert.equal(hSnap.observed.model, null);
  assert.equal(hSnap.requested.inlinePeer, true);

  const gSnap = makeExecutionSnapshot(reg.byId['custom-gpt'], reg.revision);
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(gSnap)), gSnap);

  const aSnap = makeExecutionSnapshot(reg.byId['custom-acp-min'], reg.revision);
  assert.deepEqual(parseExecutionSnapshot(JSON.stringify(aSnap)), aSnap);

  // 拒绝跨驱动伪装或非法 workerId；允许任意内置槽位改绑任意已注册驱动
  assert.equal(parseExecutionSnapshot({ ...hSnap, adapter: 'agy-acp' }), null);
  assert.equal(parseExecutionSnapshot({ ...hSnap, role: 'acp' }), null);
  assert.equal(parseExecutionSnapshot({ ...gSnap, workerId: 'unknown-slot' }), null);
  assert.deepEqual(parseExecutionSnapshot({ ...gSnap, workerId: 'worker' }), { ...gSnap, workerId: 'worker' });
});

test('2b. 内置 4 槽位任意改绑 3 驱动、缺省规则与 driverPriority 补齐稳定排序', () => {
  assert.deepEqual(DEFAULT_DRIVER_PRIORITY, ['agy-acp', 'codex-gpt', 'hermes-acp']);
  assert.deepEqual(resolveEffectiveDriverPriority(['hermes-acp']), ['hermes-acp', 'agy-acp', 'codex-gpt']);
  assert.deepEqual(validateDriverPriority(['codex-gpt', 'hermes-acp']), ['codex-gpt', 'hermes-acp']);

  for (const badPrio of [[], ['agy-acp', 'agy-acp'], ['unknown'], 'agy-acp', ['agy-acp', 'codex-gpt', 'hermes-acp', 'extra']]) {
    assert.throws(() => parseWorkersConfigV2({ schemaVersion: 2, revision: 1, driverPriority: badPrio }));
  }
  assert.throws(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, driverPriority: ['hermes-acp'] }, { allowV2: false }));

  // gpt-expert 改绑至 agy-acp 必须显式提供合法 model 与 effort
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { 'gpt-expert': { adapter: 'agy-acp' } },
  }));
  // worker 改绑至 codex-gpt 不支持 inlinePeer: true
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { adapter: 'codex-gpt', inlinePeer: true } },
  }));
  // 坏 adapter 拒绝
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { adapter: 'invalid-drv' } },
  }));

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
  assert.deepEqual(
    reg.workers.map((w) => w.id),
    ['worker', 'custom-h1', 'heavy-worker', 'custom-g1', 'agy-expert', 'gpt-expert'],
  );

  // worker → hermes-acp：model/effort 缺省归 null（不沿用 gemini-helium/high）、mode 归 null、role=hermes、memoryScope=case、inlinePeer=true
  assert.equal(reg.byId.worker.adapter, 'hermes-acp');
  assert.equal(reg.byId.worker.role, 'hermes');
  assert.equal(reg.byId.worker.model, null);
  assert.equal(reg.byId.worker.effort, null);
  assert.equal(reg.byId.worker.mode, null);
  assert.equal(reg.byId.worker.memoryScope, 'case');
  assert.equal(reg.byId.worker.inlinePeer, true);

  // heavy-worker → codex-gpt：inlinePeer 自动归 false（不继承原槽位 true），model/effort 归 null，role=gpt
  assert.equal(reg.byId['heavy-worker'].adapter, 'codex-gpt');
  assert.equal(reg.byId['heavy-worker'].role, 'gpt');
  assert.equal(reg.byId['heavy-worker'].model, null);
  assert.equal(reg.byId['heavy-worker'].effort, null);
  assert.equal(reg.byId['heavy-worker'].mode, null);
  assert.equal(reg.byId['heavy-worker'].inlinePeer, false);

  // gpt-expert → agy-acp：保留显式 model/effort/label/purposeHint，mode='auto'，role='acp'，inlinePeer 保持默认 false
  assert.equal(reg.byId['gpt-expert'].adapter, 'agy-acp');
  assert.equal(reg.byId['gpt-expert'].role, 'acp');
  assert.equal(reg.byId['gpt-expert'].model, 'gemini-4-neon');
  assert.equal(reg.byId['gpt-expert'].effort, 'xhigh');
  assert.equal(reg.byId['gpt-expert'].mode, 'auto');
  assert.equal(reg.byId['gpt-expert'].label, 'AGY 专家复核');
  assert.equal(reg.byId['gpt-expert'].inlinePeer, false);

  // 快照往返校验（3 种改绑槽位全部支持）
  for (const slotId of ['worker', 'heavy-worker', 'gpt-expert']) {
    const snap = makeExecutionSnapshot(reg.byId[slotId], reg.revision);
    assert.deepEqual(parseExecutionSnapshot(JSON.stringify(snap)), snap);
  }

  // 公开目录透出 driverPriority 并按其稳定排序
  const pub = projectPublicWorkersCatalog(reg, { codexAvailable: true, hermesAvailable: false });
  assert.deepEqual(pub.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);
  assert.deepEqual(pub.workers.map((w) => w.id), ['worker', 'custom-h1', 'heavy-worker', 'custom-g1', 'agy-expert', 'gpt-expert']);
  assert.equal(pub.workers[0].available, false);
  assert.equal(sortWorkersByDriverPriority([{ adapter: 'agy-acp', n: 1 }, { adapter: 'hermes-acp', n: 2 }], ['hermes-acp']).map((x) => x.n).join(','), '2,1');
});

test('3. case.mjs：模板默认额度、成员名册归一化、五动作校验与跨入口业务意图归一化', () => {
  assert.deepEqual(CASE_ACTIONS, ['start', 'pause', 'resume', 'close', 'release']);
  assert.equal(CASE_TEMPLATE_DEFAULTS.single.maxRuns, 1);
  assert.equal(CASE_TEMPLATE_DEFAULTS.single.peerMode, 'end_turn');
  assert.equal(CASE_TEMPLATE_DEFAULTS.consult.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.review_loop.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.salon.peerMode, 'inline');
  assert.equal(CASE_TEMPLATE_DEFAULTS.review_loop.maxReworks, 0);
  assert.equal(getCaseTemplateDefaults('review_loop').independentReview, true);
  assert.equal(getCaseTemplateDefaults('salon').startMode, 'blind_parallel');

  // review_loop 成员归一化：独立盲审默认不互开 canAsk/canHandover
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

  // salon 默认同案互开 canAsk，但禁止指向自身或名册外成员
  const salonMembers = normalizeCaseMembers(
    [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
    { template: 'salon' },
  );
  assert.deepEqual(salonMembers[0].canAsk, ['b']);
  assert.deepEqual(salonMembers[1].canAsk, ['a']);
  assert.throws(() => normalizeCaseMembers([{ id: 'a', profile: 'worker', canAsk: ['a'] }, { id: 'b', profile: 'gpt-expert' }], { template: 'salon' }));
  assert.throws(() => normalizeCaseMembers([{ id: 'a', profile: 'worker', canAsk: ['ghost'] }, { id: 'b', profile: 'gpt-expert' }], { template: 'salon' }));

  // 五动作校验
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

  assert.throws(() => parseCaseInput({
    action: 'start',
    requestId: 'req-bad-reuse',
    template: 'single',
    brief: 'reuse 缺少 workspaceId',
    members: [{ profile: 'worker' }],
    workspace: { mode: 'reuse' },
  }), (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT);

  const pause = parseCaseInput({ action: 'pause', requestId: 'rq-p', caseId: 'c1', expectedRevision: 1, reason: '人工检查' });
  assert.equal(pause.action, 'pause');
  const resume = parseCaseInput({ action: 'resume', requestId: 'rq-r', caseId: 'c1', expectedRevision: 2, next: 'rework', extraRuns: 2, message: '按 R1 返工' });
  assert.equal(resume.next, 'rework');
  assert.equal(resume.extraRuns, 2);
  const close = parseCaseInput({ action: 'close', requestId: 'rq-c', caseId: 'c1', expectedRevision: 3, acceptVersion: 12, reviewId: 'run-r1' });
  assert.equal(close.acceptVersion, 12);
  assert.equal(close.reviewId, 'run-r1');
  const release = parseCaseInput({ action: 'release', requestId: 'rq-rel', caseId: 'c1', expectedRevision: 4, runId: 'run-u1', confirmedStopped: true, note: '已确认进程退出' });
  assert.equal(release.confirmedStopped, true);

  // dispatch 与 case.start(single) 统一规范化意图（剥离 actor/conversationId/等待时长/展示选项）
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

  // 成员 inlinePeer 三态（省略/null -> null、true -> true、false -> false）与幂等指纹区分
  const triMembers = normalizeCaseMembers(
    [
      { id: 'def', profile: 'worker' },
      { id: 'on', profile: 'worker', inlinePeer: true },
      { id: 'off', profile: 'worker', inlinePeer: false },
      { id: 'nil', profile: 'worker', inlinePeer: null },
    ],
    { template: 'consult' },
  );
  assert.equal(triMembers[0].inlinePeer, null);
  assert.equal(triMembers[1].inlinePeer, true);
  assert.equal(triMembers[2].inlinePeer, false);
  assert.equal(triMembers[3].inlinePeer, null);
  const startTri = parseCaseInput({
    action: 'start',
    requestId: 'rq-tri',
    template: 'consult',
    brief: 'tri-state',
    members: [
      { id: 'm1', profile: 'worker' },
      { id: 'm2', profile: 'worker', inlinePeer: false },
    ],
  });
  assert.equal(startTri.peerMode, 'inline');
  assert.equal(startTri.members[0].inlinePeer, null);
  assert.equal(startTri.members[1].inlinePeer, false);
  assert.deepEqual(parseCaseInput(startTri), startTri);

  const idempNull = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-ip',
    template: 'consult',
    projectPath: 'W:\\repo',
    brief: 'tri',
    members: [{ id: 'm1', profile: 'worker' }],
  });
  const idempTrue = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-ip',
    template: 'consult',
    projectPath: 'W:\\repo',
    brief: 'tri',
    members: [{ id: 'm1', profile: 'worker', inlinePeer: true }],
  });
  const idempFalse = buildCanonicalIntentForIdempotency({
    action: 'start',
    requestId: 'rq-ip',
    template: 'consult',
    projectPath: 'W:\\repo',
    brief: 'tri',
    members: [{ id: 'm1', profile: 'worker', inlinePeer: false }],
  });
  assert.notEqual(idempNull.canonical, idempTrue.canonical);
  assert.notEqual(idempNull.canonical, idempFalse.canonical);
  assert.notEqual(idempTrue.canonical, idempFalse.canonical);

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
  assert.equal(
    intentFromDispatch.canonical.includes('"inlinePeer":false'),
    true,
    'dispatch 省略 inlinePeer 时 canonicalIntent 必须保持 "inlinePeer":false 以兼容 v4.0.0 历史行重放',
  );
  assert.equal(
    intentFromCase.canonical.includes('"inlinePeer":false'),
    true,
    'case.start(single) 省略 inlinePeer 时 canonicalIntent 必须保持 "inlinePeer":false 以兼容既有账本重放',
  );
  assert.equal(dispatchNorm.members[0].inlinePeer, false);
  const startSingleNorm = parseCaseInput({
    action: 'start',
    requestId: 'rq-single-default',
    template: 'single',
    brief: '单任务默认快照对齐',
    members: [{ profile: 'worker' }],
  });
  assert.equal(startSingleNorm.members[0].inlinePeer, false);
  // 多成员模板（consult/review_loop/salon）继续严格区分 null / true / false
  for (const tpl of ['consult', 'review_loop', 'salon']) {
    const membersBase = tpl === 'consult'
      ? [{ id: 'm1', profile: 'worker' }]
      : [{ id: 'm1', profile: 'worker' }, { id: 'm2', profile: 'worker' }];
    const iNull = buildCanonicalIntentForIdempotency({
      action: 'start',
      requestId: `rq-${tpl}-ip`,
      template: tpl,
      projectPath: 'W:\\repo',
      brief: 'tri-multi',
      members: membersBase,
    });
    const iTrue = buildCanonicalIntentForIdempotency({
      action: 'start',
      requestId: `rq-${tpl}-ip`,
      template: tpl,
      projectPath: 'W:\\repo',
      brief: 'tri-multi',
      members: [{ ...membersBase[0], inlinePeer: true }, ...membersBase.slice(1)],
    });
    const iFalse = buildCanonicalIntentForIdempotency({
      action: 'start',
      requestId: `rq-${tpl}-ip`,
      template: tpl,
      projectPath: 'W:\\repo',
      brief: 'tri-multi',
      members: [{ ...membersBase[0], inlinePeer: false }, ...membersBase.slice(1)],
    });
    assert.ok(iNull.canonical.includes('"inlinePeer":null'), `${tpl} 省略 inlinePeer 应保留 null`);
    assert.ok(iTrue.canonical.includes('"inlinePeer":true'), `${tpl} 显式 inlinePeer:true 应保留 true`);
    assert.ok(iFalse.canonical.includes('"inlinePeer":false'), `${tpl} 显式 inlinePeer:false 应保留 false`);
    assert.notEqual(iNull.canonical, iTrue.canonical);
    assert.notEqual(iNull.canonical, iFalse.canonical);
    assert.notEqual(iTrue.canonical, iFalse.canonical);
  }

  const intentDiffPrompt = buildCanonicalIntentForIdempotency({
    requestId: 'rq-uni',
    projectPath: 'W:\\repo',
    purpose: 'implement',
    prompt: '改成另一个任务',
    isolation: 'worktree',
    scope: ['src/a.mjs'],
  });
  assert.notEqual(intentFromDispatch.canonical, intentDiffPrompt.canonical);
});

test('4. peer.mjs：回合末 ovsr-action 解析、普通单发无尾块、错误保留原文、名册权限与深度 1', () => {
  assert.equal(PEER_MAX_DEPTH, 1);

  // 普通单发无尾块 -> 正常完成
  const plain = parseOvsrAction('已完成分析并修改测试，全部通过。');
  assert.equal(plain.ok, true);
  assert.equal(plain.hasAction, false);
  assert.equal(plain.action.action, 'complete');
  assert.equal(plain.action.implicit, true);
  assert.equal(plain.bodyText, '已完成分析并修改测试，全部通过。');

  // 要求尾块时缺失报错且保留原文
  const missingReq = parseOvsrAction('正文报告内容', { requireBlock: true });
  assert.equal(missingReq.ok, false);
  assert.equal(missingReq.code, 'missing_action');
  assert.equal(missingReq.executed, false);
  assert.equal(missingReq.rawReport, '正文报告内容');

  // 合法 ask_peer（问 N 人预扣 N+1）
  const askRaw = [
    '发现接口边界不明确。',
    '',
    '```ovsr-action',
    JSON.stringify({ action: 'ask_peer', to: ['rev1', 'rev2'], question: '请确认错误码契约', refs: ['src/shared/case.mjs'] }),
    '```',
  ].join('\n');
  const askParsed = parseOvsrAction(askRaw);
  assert.equal(askParsed.ok, true);
  assert.equal(askParsed.hasAction, true);
  assert.equal(askParsed.executed, true);
  assert.deepEqual(askParsed.action.to, ['rev1', 'rev2']);
  assert.deepEqual(computeActionBudgetCost(askParsed.action), { dispatchCost: 2, returnHold: 1, total: 3 });

  // 合法 handover / ask_human / complete
  const handParsed = parseOvsrAction('交接说明\n```ovsr-action\n{"action":"handover","to":"author","nextStep":"执行返工"}\n```');
  assert.equal(handParsed.ok, true);
  assert.deepEqual(computeActionBudgetCost(handParsed.action), { dispatchCost: 1, returnHold: 0, total: 1 });

  const humanParsed = parseOvsrAction('需要确认\n```ovsr-action\n{"action":"ask_human","question":"选方案 A 还是 B?","options":["A","B"]}\n```');
  assert.equal(humanParsed.ok, true);
  assert.deepEqual(humanParsed.action.options, ['A', 'B']);
  assert.deepEqual(computeActionBudgetCost(humanParsed.action), { dispatchCost: 0, returnHold: 0, total: 0 });

  const compParsed = parseOvsrAction('收尾\n```ovsr-action\n{"action":"complete","message":"全部完成"}\n```');
  assert.equal(compParsed.ok, true);
  assert.equal(compParsed.action.message, '全部完成');

  // 异常尾块格式错误：全部保留原文报告并给出未执行原因
  const badCases = [
    ['未闭合', '报告原文 A\n```ovsr-action\n{"action":"complete"}', 'unclosed_action'],
    ['非末尾', '报告原文 B\n```ovsr-action\n{"action":"complete"}\n```\n尾部多出文字', 'non_trailing_action'],
    ['重复块', '报告原文 C\n```ovsr-action\n{"action":"complete"}\n```\n```ovsr-action\n{"action":"complete"}\n```', 'duplicate_action'],
    ['非法 JSON', '报告原文 D\n```ovsr-action\n{not-json}\n```', 'invalid_json'],
    ['空块', '报告原文 E\n```ovsr-action\n   \n```', 'invalid_json'],
    ['未授权字段', '报告原文 F\n```ovsr-action\n{"action":"complete","shell":"rm -rf /"}\n```', 'invalid_action_schema'],
  ];
  for (const [label, text, expectedCode] of badCases) {
    const res = parseOvsrAction(text);
    assert.equal(res.ok, false, `${label} 应拒收`);
    assert.equal(res.executed, false, `${label} 不得标记已执行`);
    assert.equal(res.code, expectedCode, `${label} 错误码应为 ${expectedCode}`);
    assert.equal(res.rawReport, text, `${label} 必须保留原文报告`);
  }

  // 代码示例里的嵌套代码块不误判（仅识别顶层 fence）
  const nestedDoc = [
    '说明文档包含示例：',
    '````markdown',
    '```ovsr-action',
    '{"action":"ask_peer","to":"ghost","question":"示例"}',
    '```',
    '````',
    '',
    '```ovsr-action',
    '{"action":"complete","message":"真实收尾"}',
    '```',
  ].join('\n');
  const nestedRes = parseOvsrAction(nestedDoc);
  assert.equal(nestedRes.ok, true);
  assert.equal(nestedRes.action.action, 'complete');

  // 名册权限与盲审隔离
  const members = [
    { id: 'author', role: 'author', canAsk: ['rev1', 'helper'], canHandover: ['helper'] },
    { id: 'rev1', role: 'reviewer', canAsk: ['author'], canHandover: [] },
    { id: 'helper', role: 'advisor', canAsk: ['author'], canHandover: [] },
  ];
  assert.equal(canAsk(members, 'author', ['helper']).allowed, true);
  assert.equal(canAsk(members, 'author', ['rev1'], { independentReviewActive: true }).allowed, false);
  assert.equal(canAsk(members, 'author', ['rev1'], { independentReviewActive: true }).denied[0].code, 'blind_review_blocked');
  assert.equal(canAsk(members, 'author', ['author']).denied[0].code, 'self_call');
  assert.equal(canAsk(members, 'helper', ['rev1']).denied[0].code, 'peer_not_authorized');
  assert.equal(canHandover(members, 'author', 'helper').allowed, true);
  assert.equal(canHandover(members, 'helper', 'author').allowed, false);

  // 深度 1 判定：普通触发 depth=0 允许，ask 答疑者 depth=1 禁止再 ask_peer/handover
  assert.equal(getPeerCallDepth({ kind: 'control', payload: {} }), 0);
  assert.equal(getPeerCallDepth({ kind: 'ask', payload: {} }), 1);
  assert.equal(isPeerDepthAllowed(0), true);
  assert.equal(isPeerDepthAllowed(1), false);
  assert.equal(checkPeerActionDepth('ask_peer', 0).allowed, true);
  assert.equal(checkPeerActionDepth('ask_peer', 1).allowed, false);
  assert.equal(checkPeerActionDepth('ask_peer', 1).code, 'peer_depth_exceeded');
  assert.equal(checkPeerActionDepth('handover', 1).allowed, false);
  assert.equal(checkPeerActionDepth('ask_human', 1).allowed, true);
  assert.equal(checkPeerActionDepth('complete', 1).allowed, true);
});

test('5. 回归：buildCanonicalIntentForIdempotency 严格校验 title/projectPath/projectId、盲审全阻断与 workers v2 口径统一', () => {
  // P1-1: buildCanonicalIntentForIdempotency 先全量校验 title/projectPath/projectId，再从 intent/canonical 剥离
  assert.throws(
    () => buildCanonicalIntentForIdempotency({
      action: 'start',
      requestId: 'rq-bad-title',
      template: 'single',
      projectPath: 'W:\\repo',
      title: '   ',
      brief: '空标题应拒收',
      members: [{ profile: 'worker' }],
    }),
    (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => buildCanonicalIntentForIdempotency({
      action: 'start',
      requestId: 'rq-both-target',
      template: 'single',
      projectPath: 'W:\\repo',
      projectId: 'proj-1',
      brief: '互斥目标应拒收',
      members: [{ profile: 'worker' }],
    }),
    (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => buildCanonicalIntentForIdempotency({
      requestId: 'rq-unc-target',
      projectPath: '\\\\server\\share\\repo',
      purpose: 'implement',
      prompt: 'UNC 路径应拒收',
    }),
    (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
  );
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

  // P1-4: independentReviewActive=true 时阻断全部角色组合的 ask_peer 与 handover
  const mixedMembers = [
    { id: 'author', role: 'author', canAsk: ['helper', 'rev1'], canHandover: ['helper'] },
    { id: 'helper', role: 'advisor', canAsk: ['rev1', 'author'], canHandover: ['rev1'] },
    { id: 'rev1', role: 'reviewer', canAsk: ['helper', 'author'], canHandover: ['author'] },
    { id: 'p1', role: 'peer', canAsk: ['p2'], canHandover: ['p2'] },
    { id: 'p2', role: 'peer', canAsk: ['p1'], canHandover: [] },
  ];
  assert.equal(canAsk(mixedMembers, 'author', ['helper'], { independentReviewActive: true }).allowed, false);
  assert.equal(canAsk(mixedMembers, 'author', ['helper'], { independentReviewActive: true }).denied[0].code, 'blind_review_blocked');
  assert.equal(canAsk(mixedMembers, 'helper', ['rev1'], { independentReviewActive: true }).denied[0].code, 'blind_review_blocked');
  assert.equal(canAsk(mixedMembers, 'p1', ['p2'], { independentReviewActive: true }).denied[0].code, 'blind_review_blocked');
  assert.equal(canHandover(mixedMembers, 'author', 'helper', { independentReviewActive: true }).code, 'blind_review_blocked');
  assert.equal(canHandover(mixedMembers, 'p1', 'p2', { independentReviewActive: true }).code, 'blind_review_blocked');

  // P2-2: 内置 agy-acp 槽位拒绝 null model/effort，custom-* 仍允许 null；observed.hermesHome 上限 4096
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { model: null } },
  }));
  assert.throws(() => parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    slots: { 'agy-expert': { effort: null } },
  }));
  const customOk = parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-acp-null', adapter: 'agy-acp', model: null, effort: null }],
  });
  assert.equal(customOk.presets[0].model, null);
  const longHome = `C:\\${'a'.repeat(300)}\\hermes`;
  const reg = buildEffectiveWorkerRegistry(parseWorkersConfigV2({
    schemaVersion: 2,
    revision: 2,
    presets: [{ id: 'custom-h-long', adapter: 'hermes-acp' }],
  }));
  const longSnap = makeExecutionSnapshot(reg.byId['custom-h-long'], 2, {
    observed: { model: null, hermesHome: longHome },
  });
  assert.equal(parseExecutionSnapshot(JSON.stringify(longSnap))?.observed?.hermesHome, longHome);
  assert.throws(() => makeExecutionSnapshot(reg.byId['custom-h-long'], 2, {
    observed: { hermesHome: `C:\\${'b'.repeat(4100)}` },
  }));
});

test('6. 全仓单向分层导入守卫：仅匹配真实 import/export/import() 语句，严守单向依赖与零静态 node:sqlite', () => {
  const sharedDir = path.join(REPO_ROOT, 'src', 'shared');
  const storeDir = path.join(REPO_ROOT, 'src', 'store');
  const ctlDir = path.join(REPO_ROOT, 'src', 'ctl');
  const sidecarDir = path.join(REPO_ROOT, 'src', 'sidecar');
  const mcpDir = path.join(REPO_ROOT, 'src', 'mcp');

  function stripComments(source) {
    return source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  }

  function extractModuleSpecifiers(source) {
    const clean = stripComments(source);
    const specs = [];
    for (const m of clean.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      specs.push({ spec: m[1], isStaticImport: /^\s*import\b/.test(m[0]) });
    }
    for (const m of clean.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      specs.push({ spec: m[1], isStaticImport: false });
    }
    return specs;
  }

  // 1) 已退休旧模块不得残留
  for (const retired of [
    'src/shared/salon.mjs',
    'src/store/schema.mjs',
    'src/store/runs.mjs',
    'src/store/run-mutations.mjs',
    'src/store/run-projections.mjs',
    'src/store/run-queries.mjs',
    'src/store/salon-state.mjs',
    'src/store/salon-mutations.mjs',
    'src/store/salon-queries.mjs',
    'src/sidecar/salon.mjs',
    'src/sidecar/salon-advance.mjs',
    'src/sidecar/salon-audit.mjs',
    'src/sidecar/salon-dispatch.mjs',
    'src/sidecar/salon-eval.mjs',
    'src/sidecar/salon-settlement.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, retired)), false, `退休模块应已删除：${retired}`);
  }

  // 2) src/sidecar/（除 entry.mjs）零 ../adapters/、../store/、../mcp/、../ui/ 导入
  const sidecarFiles = fs.readdirSync(sidecarDir).filter((n) => n.endsWith('.mjs') && n !== 'entry.mjs').sort();
  assert.ok(sidecarFiles.includes('case-engine.mjs') && sidecarFiles.includes('service.mjs'));
  for (const name of sidecarFiles) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(sidecarDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(adapters|store|mcp|ui)\//.test(spec), false, `src/sidecar/${name} 不得导入 ${spec}`);
    }
  }

  // 3) src/mcp/ 零 ../adapters/、../store/、../sidecar/、../ui/ 导入
  const mcpFiles = fs.readdirSync(mcpDir).filter((n) => n.endsWith('.mjs')).sort();
  assert.ok(mcpFiles.length > 0);
  for (const name of mcpFiles) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(mcpDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(adapters|store|sidecar|ui)\//.test(spec), false, `src/mcp/${name} 不得导入 ${spec}`);
    }
  }

  // 4) src/ctl/ 零 ../store/、../sidecar/、../mcp/、../ui/ 导入
  for (const name of fs.readdirSync(ctlDir).filter((n) => n.endsWith('.mjs'))) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(ctlDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(store|sidecar|mcp|ui)\//.test(spec), false, `src/ctl/${name} 不得导入 ${spec}`);
    }
  }

  // 5) src/shared/（除 paths.mjs 仅允许 node:path）零 node:* 与上层依赖
  for (const name of fs.readdirSync(sharedDir).filter((n) => n.endsWith('.mjs'))) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(sharedDir, name), 'utf8'));
    for (const { spec } of specs) {
      assert.equal(/^\.\.\/(platform|store|adapters|ctl|sidecar|mcp|ui)\//.test(spec), false, `src/shared/${name} 不得导入 ${spec}`);
      if (name === 'paths.mjs') {
        if (spec.startsWith('node:')) assert.equal(spec, 'node:path', `src/shared/paths.mjs 仅允许 node:path`);
      } else {
        assert.equal(spec.startsWith('node:'), false, `src/shared/${name} 必须零 node:* 依赖`);
      }
    }
  }

  // 6) src/store/ 严禁顶层静态 import 'node:sqlite' 与上层依赖
  for (const name of fs.readdirSync(storeDir).filter((n) => n.endsWith('.mjs'))) {
    const specs = extractModuleSpecifiers(fs.readFileSync(path.join(storeDir, name), 'utf8'));
    for (const { spec, isStaticImport } of specs) {
      assert.equal(spec === 'node:sqlite' && isStaticImport, false, `src/store/${name} 严禁静态导入 node:sqlite`);
      assert.equal(/^\.\.\/(adapters|ctl|sidecar|mcp|ui)\//.test(spec), false, `src/store/${name} 不得导入 ${spec}`);
    }
  }

  // 7) src/sidecar/entry.mjs 保持直接执行守卫与 v4 SQLite/产物目录约定（不绑定换行缩进）
  const entrySrc = fs.readFileSync(path.join(sidecarDir, 'entry.mjs'), 'utf8');
  assert.ok(entrySrc.includes('isDirectSidecarExecution'));
  assert.ok(entrySrc.includes('overseer-v4.sqlite'));
  assert.ok(entrySrc.includes("'runs-v4'"));
});

test('7. 参数化纯文本规则：createOvsrActionScanner 超长围栏扫描与 classifyReviewVerdict 结论判定', () => {
  // 7a) createOvsrActionScanner：超长报告 / 重叠区单块 / 头尾重复 / 中段重复 / 未闭合 / 尾随非空 / 超 8KiB 块 / 嵌套示例
  const scanMatrix = [
    {
      name: '540KiB 重叠区末尾唯一合法 complete 块',
      chunks: [`${'a'.repeat(540 * 1024)}\n\n`, '```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: false, parsedAction: 'complete' },
    },
    {
      name: '头尾双 ovsr-action（>600KiB 不重叠）',
      chunks: ['```ovsr-action\n{"action":"complete"}\n```\n', 'x'.repeat(600 * 1024), '\n```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 2, unclosed: false, trailingNonEmpty: false },
    },
    {
      name: '520KiB 后中段藏块 + 尾部合法块',
      chunks: [`${'h'.repeat(520 * 1024)}\n`, '```ovsr-action\n{"action":"complete"}\n```\n', `${'m'.repeat(100 * 1024)}\n`, '```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 2, unclosed: false, trailingNonEmpty: false },
    },
    {
      name: '超长报告末尾未闭合围栏',
      chunks: [`${'中'.repeat(180_000)}\n\n`, '```ovsr-action\n{"action":"ask_human","question":"未闭合'],
      expect: { blockCount: 1, unclosed: true, trailingNonEmpty: false },
    },
    {
      name: '控制块后存在尾随非空正文',
      chunks: ['```ovsr-action\n{"action":"complete"}\n```\n', '多出的正文\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: true },
    },
    {
      name: '单个 ovsr-action 块超 8KiB',
      chunks: [`${'z'.repeat(128)}\n`, '```ovsr-action\n', `{"action":"ask_human","question":"${'x'.repeat(9 * 1024)}"}\n`, '```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: true },
    },
    {
      name: '嵌套示例块不误判（仅识别顶层真实尾块）',
      chunks: ['````markdown\n```ovsr-action\n{"action":"ask_peer","to":"ghost","question":"ex"}\n```\n````\n', '\n```ovsr-action\n{"action":"ask_human","question":"真实确认"}\n```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: false, parsedAction: 'ask_human' },
    },
    {
      name: '纯超长正文无控制块',
      chunks: ['p'.repeat(540 * 1024)],
      expect: { blockCount: 0, unclosed: false, trailingNonEmpty: false },
    },
  ];
  for (const row of scanMatrix) {
    const scanner = createOvsrActionScanner();
    for (const ch of row.chunks) scanner.feed(ch);
    const out = scanner.finish();
    assert.equal(out.blockCount, row.expect.blockCount, `${row.name}: blockCount`);
    assert.equal(out.unclosed, row.expect.unclosed, `${row.name}: unclosed`);
    assert.equal(out.trailingNonEmpty, row.expect.trailingNonEmpty, `${row.name}: trailingNonEmpty`);
    if (row.expect.tooLarge !== undefined) {
      assert.equal(out.lastBlock?.tooLarge, row.expect.tooLarge, `${row.name}: tooLarge`);
    }
    if (row.expect.parsedAction) {
      const parsed = parseOvsrAction(`\`\`\`ovsr-action\n${out.lastBlock.text}\n\`\`\``, { requireBlock: true });
      assert.equal(parsed.ok, true, `${row.name}: parsed.ok`);
      assert.equal(parsed.action.action, row.expect.parsedAction, `${row.name}: parsed.action`);
    }
  }

  // 7b) classifyReviewVerdict：Verdict: revise / Promise.reject() 误判防回归 / Verdict: reject / 无需修改
  const verdictMatrix = [
    [`${'概述说明'.repeat(120)}\n\nVerdict: revise\n请修正边界条件。`, 'changes_requested'],
    ['已验证 Promise.reject() 分支正确，无需修改。', 'approve'],
    ['处理了 Promise.reject 异常路径，看起来 LGTM。', 'approve'],
    ['Verdict: reject', 'changes_requested'],
    ['结论：rejected，存在边界错误', 'changes_requested'],
    ['整体设计清晰，无需修改。', 'approve'],
    ['结论：需要修改并发边界', 'changes_requested'],
  ];
  for (const [text, expected] of verdictMatrix) {
    assert.equal(classifyReviewVerdict(text), expected, `verdict mismatch for: ${text.slice(0, 40)}`);
  }
});

test('8. Batch 3 P1-2：唯一真相源收敛、共享 MCP 错误分支 Schema 与解耦守卫', () => {
  // 枚举与上限唯一真相源
  assert.equal(PURPOSES, CASE_PURPOSES);
  assert.equal(ADAPTERS, REGISTERED_DRIVERS);
  assert.equal(CONTRACT_TERMINAL_RUN_STATUSES, TERMINAL_RUN_STATUSES);
  assert.deepEqual(RUN_STATUSES, [...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]);
  for (const scope of MEMORY_SCOPES) {
    assert.equal(isValidMemoryScope(scope), true);
  }
  assert.equal(isValidMemoryScope('invalid_scope'), false);
  assert.equal(MAX_CASE_BRIEF_LEN, 32_768);
  assert.equal(MAX_CASE_MESSAGE_LEN, 16_384);
  assert.equal(MAX_CASE_NOTE_LEN, 2_048);
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  for (const s of ACTIVE_RUN_STATUSES) {
    assert.equal(isActiveRunStatus(s), true);
    assert.equal(isTerminalRunStatus(s), false);
  }
  for (const s of TERMINAL_RUN_STATUSES) {
    assert.equal(isActiveRunStatus(s), false);
    assert.equal(isTerminalRunStatus(s), true);
  }

  // MCP 错误分支 11 字段在 tool-defs.mjs 与 wait-schema.mjs 严格同构
  const expectedErrBranch = buildMcpErrorResultBranch(NEXT_HINTS);
  assert.equal(Object.keys(expectedErrBranch.properties.error.properties).length, 11);
  assert.deepEqual(WAIT_RESULT_SCHEMA.oneOf[1], expectedErrBranch);
  assert.deepEqual(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[1], expectedErrBranch);
  for (const def of TOOL_DEFS) {
    if (def.name === 'overseer_wait' || def.name === 'overseer_submit_wait') continue;
    assert.deepEqual(def.outputSchema.oneOf[1], expectedErrBranch, `${def.name} 错误分支 Schema 应与共享辅助一致`);
  }

  // 解耦与去重守卫
  const settlementSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/sidecar/case-settlement.mjs'), 'utf8');
  assert.equal(/case-advance\.mjs/.test(settlementSrc), false, 'case-settlement.mjs 严禁再反向依赖 case-advance.mjs');
  for (const rel of [
    'src/sidecar/ipc.mjs',
    'src/mcp/server.mjs',
    'src/mcp/wait-queries.mjs',
    'src/sidecar/case-engine.mjs',
    'src/sidecar/case-settlement.mjs',
    'src/sidecar/case-advance.mjs',
    'src/sidecar/peer.mjs',
    'src/store/cases.mjs',
    'src/store/cases-workspaces.mjs',
    'src/store/cases-queries.mjs',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/function isPlainObject\b/.test(src), false, `${rel} 不得重复定义 isPlainObject`);
    assert.equal(/\bconst (?:TERMINAL_SET|TERMINAL_STATUS_SET|ACTIVE_STATUS_SET)\b/.test(src), false, `${rel} 不得重复构造状态 Set`);
  }
  for (const rel of ['src/mcp/server.mjs', 'src/mcp/peer-server.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/const SUPPORTED_PROTOCOL_VERSIONS\b/.test(src), false, `${rel} 不得硬编码 SUPPORTED_PROTOCOL_VERSIONS`);
  }
});
