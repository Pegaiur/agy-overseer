// tests/unit/drivers/wave2-observability-and-policy.test.ts — Wave 2 跨驱动观测契约、Codex 对象态 sandbox、ACP 策略诊断与 Hermes 三态 Gateway 单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIG_DIAGNOSTICS_MAX_ALLOWED_VALUES,
  CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS,
  clipAllowedValuesForDisplay,
  isConfigModeDecision,
  isConfigVerificationStatus,
  isHermesGatewayState,
  sanitizeRunLiveness,
} from '@ovsr/protocol';
import {
  applyAcpSessionConfig,
  applyObservedConfigUpdate,
  assertAcpWriteModeReady,
  buildAcpConfigDiagnosticsSnapshot,
  buildAcpSessionBinding,
  buildCodexCurrentBinding,
  classifyHermesGatewayEvidence,
  createAcpSessionState,
  decodeCodexSandboxValue,
  detectHermesGatewayEvidence,
  mergeCodexObservedFromPayload,
  mergeHermesGatewayState,
  type AcpTransport,
  type CodexObservedState,
} from '@ovsr/drivers';
import { projectRunWaitItem } from '@ovsr/mcp';
import { extractRunObservabilitySummary } from '../../../packages/store/src/queries-row-mappers.ts';

test('protocol/driver-policy：allowedValues 展示裁剪 32×64、RunLiveness 白名单过滤与枚举守卫', () => {
  // 1. 超过 32 项且含超 64 字符、控制字符与重复项
  const rawValues: string[] = [];
  for (let i = 1; i <= 40; i += 1) {
    rawValues.push(`opt-${i}`);
  }
  rawValues.push('opt-1', '   ', `long-${'x'.repeat(80)}\r\nsecret`);

  const clipped = clipAllowedValuesForDisplay(rawValues);
  assert.equal(clipped.values.length, CONFIG_DIAGNOSTICS_MAX_ALLOWED_VALUES);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.total, 41);
  assert.equal(clipped.values[0], 'opt-1');

  const singleLong = clipAllowedValuesForDisplay([`prefix-${'a'.repeat(100)}\nline2`]);
  assert.equal(singleLong.truncated, true);
  assert.equal(singleLong.total, 1);
  assert.equal(singleLong.values[0]!.length, CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS);
  assert.ok(singleLong.values[0]!.endsWith('…'));
  assert.equal(/[\r\n\x00-\x1f]/.test(singleLong.values[0]!), false);

  // 2. RunLiveness 严禁透出正文、思考内容或原始载荷
  const cleanLiveness = sanitizeRunLiveness({
    phase: 'streaming',
    lastFrameAt: '2026-12-28T01:00:00.000Z',
    lastProgressAt: '2026-12-28T01:00:01.000Z',
    lastKind: 'agent_message_chunk',
    remoteState: 'active',
    lastProbeAt: '2026-12-28T01:00:02.000Z',
    silenceExtensionsUsed: 1,
    text: '绝对禁止泄漏的正文',
    thought: '绝对禁止泄漏的思考内容',
    rawPayload: { secret: true },
  });
  assert.deepEqual(cleanLiveness, {
    phase: 'streaming',
    lastFrameAt: '2026-12-28T01:00:00.000Z',
    lastProgressAt: '2026-12-28T01:00:01.000Z',
    lastKind: 'agent_message_chunk',
    remoteState: 'active',
    lastProbeAt: '2026-12-28T01:00:02.000Z',
    silenceExtensionsUsed: 1,
  });
  assert.equal(sanitizeRunLiveness({ text: 'only forbidden' }), undefined);

  assert.equal(isConfigVerificationStatus('confirmed'), true);
  assert.equal(isConfigVerificationStatus('mismatch'), true);
  assert.equal(isConfigVerificationStatus('unsupported'), true);
  assert.equal(isConfigVerificationStatus('unverified'), true);
  assert.equal(isConfigVerificationStatus('unknown'), false);

  assert.equal(isHermesGatewayState('capabilityDeclared'), true);
  assert.equal(isHermesGatewayState('confirmedActive'), true);
  assert.equal(isHermesGatewayState('activityUnknown'), true);
  assert.equal(isHermesGatewayState('active'), false);

  assert.equal(isConfigModeDecision('applied'), true);
  assert.equal(isConfigModeDecision('readonly_skipped'), true);
  assert.equal(isConfigModeDecision('readonly_option_unsupported'), true);
  assert.equal(isConfigModeDecision('option_missing'), true);
  assert.equal(isConfigModeDecision('rpc_failed'), true);
  assert.equal(isConfigModeDecision('observed_mismatch'), true);
  assert.equal(isConfigModeDecision('host_default_preserved'), false);
  assert.equal(isConfigModeDecision('unknown'), false);
});

test('Codex 对象态 sandbox 解码兼容字符串/null 且严禁落盘 writableRoots 绝对路径', () => {
  const observed: CodexObservedState = {};

  // 1. workspaceWrite 对象态含本机绝对路径数组与 networkAccess
  mergeCodexObservedFromPayload(observed, {
    thread: {
      id: 'thr-1',
      model: 'gpt-5.3-codex',
      sandbox: {
        type: 'workspaceWrite',
        writableRoots: ['C:\\Users\\alice\\private-repo', 'W:\\dev\\secret-dir'],
        networkAccess: true,
      },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    },
  });

  assert.equal(observed.sandbox, 'workspaceWrite');
  assert.deepEqual(observed.sandboxDetail, {
    mode: 'workspace-write',
    rawType: 'workspaceWrite',
    networkAccess: true,
    writableRootsCount: 2,
  });

  const binding = buildCodexCurrentBinding(
    {
      threadId: 'thr-1',
      turnId: 'turn-1',
      ephemeral: false,
      requestedModel: 'gpt-5.3-codex',
      requestedEffort: 'high',
      observed,
      desktopProjectId: null,
    },
    true,
  );
  const serialized = JSON.stringify(binding);
  assert.equal(serialized.includes('private-repo'), false, '严禁持久化 writableRoots 本机路径');
  assert.equal(serialized.includes('secret-dir'), false, '严禁持久化 writableRoots 本机路径');
  assert.equal(serialized.includes('writableRoots"'), false, '严禁出现 writableRoots 键');
  assert.equal((binding['observed'] as Record<string, unknown>)['sandbox'], 'workspaceWrite');

  // 2. readOnly 对象态
  mergeCodexObservedFromPayload(observed, {
    sandbox: { type: 'readOnly', networkAccess: false },
  });
  assert.equal(observed.sandbox, 'readOnly');
  assert.deepEqual(observed.sandboxDetail, {
    mode: 'read-only',
    rawType: 'readOnly',
    networkAccess: false,
  });

  // 3. dangerFullAccess 对象态
  mergeCodexObservedFromPayload(observed, {
    sandbox: { type: 'dangerFullAccess' },
  });
  assert.equal(observed.sandbox, 'dangerFullAccess');
  assert.deepEqual(observed.sandboxDetail, {
    mode: 'danger-full-access',
    rawType: 'dangerFullAccess',
  });

  // 4. 既有字符串形态兼容
  mergeCodexObservedFromPayload(observed, { sandboxMode: 'workspace-write' });
  assert.equal(observed.sandbox, 'workspace-write');
  assert.deepEqual(observed.sandboxDetail, {
    mode: 'workspace-write',
    rawType: 'workspace-write',
  });

  // 5. 显式 null 清除旧值
  mergeCodexObservedFromPayload(observed, { sandbox: null });
  assert.equal(observed.sandbox, null);
  assert.equal(observed.sandboxDetail, null);

  assert.equal(decodeCodexSandboxValue(undefined), undefined);
  assert.equal(decodeCodexSandboxValue('   '), undefined);
});

test('ACP 平铺配置更新与唯一权威 binding.configDiagnostics（完整列表匹配 + 展示 32×64 裁剪）', () => {
  const state = createAcpSessionState();
  state.sessionId = 'acp-sess-1';
  const fortyModels = Array.from({ length: 40 }, (_, i) => ({
    value: `model-${i + 1}`,
  }));
  state.configOptions = [
    {
      id: 'model',
      category: 'model',
      currentValue: 'model-35',
      options: fortyModels,
    },
    {
      id: 'mode',
      category: 'mode',
      currentValue: 'auto',
      options: [{ value: 'default' }, { value: 'auto' }, { value: 'plan' }],
    },
  ];
  state.configRequested['model'] = 'model-35';
  state.configObserved['model'] = 'model-35';
  state.configRequested['mode'] = 'unsupported-mode';
  state.configObserved['mode'] = 'auto';

  // 内存匹配严格使用完整 40 项列表：第 35 项判定为 confirmed，仅展示用 allowedValues 裁剪至 32 项
  const diag1 = buildAcpConfigDiagnosticsSnapshot({ sessionState: state });
  assert.ok(diag1);
  assert.equal(diag1.model?.status, 'confirmed');
  assert.equal(diag1.model?.allowedValues?.length, 32);
  assert.equal(diag1.model?.allowedValuesTruncated, true);
  assert.equal(diag1.model?.allowedValuesTotal, 40);
  assert.equal(diag1.mode?.status, 'unsupported');
  assert.deepEqual(diag1.mode?.allowedValues, ['default', 'auto', 'plan']);

  // 平铺配置更新：单条 { configId, value, options } 增量更新既有项并刷新 observed，不覆写 requested
  applyObservedConfigUpdate(state, {
    configId: 'mode',
    value: 'plan',
    options: [{ value: 'default' }, { value: 'auto' }, { value: 'plan' }, { value: 'accept-edits' }],
  });
  assert.equal(state.configObserved['mode'], 'plan');
  assert.equal(state.configRequested['mode'], 'unsupported-mode');

  // 仅更新 options 不带 value 时保留原 currentValue 并更新允许值列表
  applyObservedConfigUpdate(state, {
    id: 'mode',
    options: [{ value: 'auto' }, { value: 'plan' }, { value: 'unsupported-mode' }],
  });
  assert.equal(state.configObserved['mode'], 'plan');

  const binding = buildAcpSessionBinding({
    sessionState: state,
    includeDeliveredMeta: false,
  });
  const diag2 = binding['configDiagnostics'] as ReturnType<typeof buildAcpConfigDiagnosticsSnapshot>;
  assert.ok(diag2);
  // unsupported-mode 已进入新 options 列表，但实测为 plan -> status='mismatch'
  assert.equal(diag2.mode?.status, 'mismatch');
  assert.equal(diag2.mode?.requested, 'unsupported-mode');
  assert.equal(diag2.mode?.observed, 'plan');
  assert.deepEqual(diag2.mode?.allowedValues, ['auto', 'plan', 'unsupported-mode']);
});

test('Hermes Gateway 三态分类与合并：仅 confirmedActive 触发阻断判定', () => {
  // 纯能力宣告 -> capabilityDeclared，不触发 detectHermesGatewayEvidence
  assert.equal(
    classifyHermesGatewayEvidence({ gateway: true }, 'capabilities'),
    'capabilityDeclared',
  );
  assert.equal(
    classifyHermesGatewayEvidence({ agentCapabilities: { gateway: true } }, 'session'),
    'capabilityDeclared',
  );
  assert.equal(detectHermesGatewayEvidence({ agentCapabilities: { gateway: true } }), false);

  // 真实后台活动 -> confirmedActive，触发 detectHermesGatewayEvidence
  assert.equal(
    classifyHermesGatewayEvidence({ backgroundActive: true }, 'update'),
    'confirmedActive',
  );
  assert.equal(
    classifyHermesGatewayEvidence({ gateway: { active: true } }, 'session'),
    'confirmedActive',
  );
  assert.equal(detectHermesGatewayEvidence({ backgroundActive: true }), true);

  // 活跃状态未知 -> activityUnknown，不触发 detectHermesGatewayEvidence
  assert.equal(
    classifyHermesGatewayEvidence({ gateway: { status: 'unknown' } }, 'session'),
    'activityUnknown',
  );
  assert.equal(detectHermesGatewayEvidence({ gateway: { status: 'unknown' } }), false);

  // 明确关闭 / 无信号 -> null
  assert.equal(classifyHermesGatewayEvidence({ gateway: { enabled: false } }, 'session'), null);
  assert.equal(classifyHermesGatewayEvidence({ backgroundActive: false }, 'update'), null);
  assert.equal(classifyHermesGatewayEvidence({}, 'session'), null);

  // B1 回归：非活跃对象态 background 与仅支持声明严禁误判为 confirmedActive
  assert.equal(classifyHermesGatewayEvidence({ background: { status: 'idle' } }, 'session'), null);
  assert.equal(
    classifyHermesGatewayEvidence({ _meta: { background: { supported: true } } }, 'session'),
    'capabilityDeclared',
  );
  assert.equal(detectHermesGatewayEvidence({ background: { status: 'idle' } }), false);
  assert.equal(detectHermesGatewayEvidence({ _meta: { background: { supported: true } } }), false);

  // 合并优先级：confirmedActive > activityUnknown > capabilityDeclared > null
  let merged = mergeHermesGatewayState(null, 'capabilityDeclared');
  assert.equal(merged, 'capabilityDeclared');
  merged = mergeHermesGatewayState(merged, 'activityUnknown');
  assert.equal(merged, 'activityUnknown');
  merged = mergeHermesGatewayState(merged, 'capabilityDeclared');
  assert.equal(merged, 'activityUnknown');
  merged = mergeHermesGatewayState(merged, 'confirmedActive');
  assert.equal(merged, 'confirmedActive');
  merged = mergeHermesGatewayState(merged, 'activityUnknown');
  assert.equal(merged, 'confirmedActive');
});

test('Wave 2（B2 回归）：ACP 平铺更新后紧接 configOptions 数组更新不会复活旧 effort', () => {
  const state = createAcpSessionState();
  state.configRequested['thought_level'] = 'high';
  applyObservedConfigUpdate(state, { configId: 'thought_level', value: 'high' });
  assert.equal(state.configObserved['thought_level'], 'high');
  assert.equal(state.configObserved['effort'], 'high');

  applyObservedConfigUpdate(state, {
    configOptions: [
      { id: 'thought_level', category: 'thought_level', currentValue: 'low', options: ['low', 'high'] },
    ],
  });
  assert.equal(state.configObserved['thought_level'], 'low');
  assert.equal(state.configObserved['effort'], 'low');
  const diag = buildAcpConfigDiagnosticsSnapshot({ sessionState: state });
  assert.equal(diag?.effort?.observed, 'low');
  assert.equal(diag?.effort?.status, 'mismatch');
});

test('Wave 2：acp-session/acp-policy 三事实解耦、32 项裁剪隔离与对外投影白名单零泄漏', async () => {
  const makeMockTransport = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      opts?: { readonly onResponse?: (raw: unknown) => void },
    ) => Promise<unknown>,
  ): AcpTransport =>
    ({
      request: async <T>(
        method: string,
        params: Record<string, unknown>,
        opts?: { readonly onResponse?: (raw: unknown) => void },
      ): Promise<T> => (await handler(method, params, opts)) as T,
    }) as unknown as AcpTransport;

  // 1. readonly_skipped：精确匹配选项值时诚实报 status='mismatch'，混合大小写仍忽略大小写跳过且不发 RPC，运行期改离后再回退仍永久锁存 runtimeDrifted=true
  const skipState = createAcpSessionState();
  skipState.sessionId = 's-skip';
  skipState.configOptions = [
    {
      id: 'mode',
      currentValue: 'default',
      options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }],
    },
  ];
  skipState.configObserved['mode'] = 'default';
  let skipRpcCount = 0;
  await applyAcpSessionConfig(
    makeMockTransport(async () => {
      skipRpcCount += 1;
      return {};
    }),
    skipState,
    { mode: 'accept-edits', skipModeConfig: true, readonlyModePolicy: true },
  );
  assert.equal(skipRpcCount, 0);
  assert.deepEqual(buildAcpConfigDiagnosticsSnapshot({ sessionState: skipState })?.mode, {
    requested: 'accept-edits',
    observed: 'default',
    status: 'mismatch',
    allowedValues: ['default', 'plan', 'accept-edits'],
    decision: 'readonly_skipped',
    runtimeDrifted: false,
  });
  applyObservedConfigUpdate(skipState, { configId: 'mode', value: 'default' });
  assert.equal(skipState.modeRuntimeDrifted, false);
  applyObservedConfigUpdate(skipState, { configId: 'mode', value: 'auto' });
  applyObservedConfigUpdate(skipState, { configId: 'mode', value: 'default' });
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: skipState })?.mode?.runtimeDrifted, true);
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: skipState })?.mode?.decision, 'readonly_skipped');

  const mixedCaseSkipState = createAcpSessionState();
  mixedCaseSkipState.sessionId = 's-skip-mixed';
  mixedCaseSkipState.configOptions = [
    {
      id: 'mode',
      currentValue: 'default',
      options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }],
    },
  ];
  mixedCaseSkipState.configObserved['mode'] = 'default';
  await applyAcpSessionConfig(
    makeMockTransport(async () => {
      skipRpcCount += 1;
      return {};
    }),
    mixedCaseSkipState,
    { mode: 'Accept-Edits', skipModeConfig: true, readonlyModePolicy: true },
  );
  assert.equal(skipRpcCount, 0);
  assert.deepEqual(buildAcpConfigDiagnosticsSnapshot({ sessionState: mixedCaseSkipState })?.mode, {
    requested: 'Accept-Edits',
    observed: 'default',
    status: 'unsupported',
    allowedValues: ['default', 'plan', 'accept-edits'],
    decision: 'readonly_skipped',
    runtimeDrifted: false,
  });

  // 2. 完整未截断 36 项列表判定：第 35 项命中并实际下发（applied），不存在的 auto 判定 readonly_option_unsupported 且展示裁剪 32 项
  const modes36 = Array.from({ length: 36 }, (_, i) => ({ value: `mode-${i + 1}` }));
  const hit35State = createAcpSessionState();
  hit35State.sessionId = 's-35';
  hit35State.configOptions = [{ id: 'mode', currentValue: 'mode-1', options: modes36 }];
  hit35State.configObserved['mode'] = 'mode-1';
  let hit35Rpc = 0;
  await applyAcpSessionConfig(
    makeMockTransport(async (_m, p, opts) => {
      hit35Rpc += 1;
      const res = { configId: 'mode', value: p['value'] };
      opts?.onResponse?.(res);
      return res;
    }),
    hit35State,
    { mode: 'mode-35', readonlyModePolicy: true },
  );
  assert.equal(hit35Rpc, 1);
  const hit35Diag = buildAcpConfigDiagnosticsSnapshot({ sessionState: hit35State })?.mode;
  assert.equal(hit35Diag?.decision, 'applied');
  assert.equal(hit35Diag?.runtimeDrifted, false);
  assert.equal(hit35Diag?.allowedValues?.length, 32);
  assert.equal(hit35Diag?.allowedValuesTruncated, true);
  assert.equal(hit35Diag?.allowedValuesTotal, 36);

  const unsupState = createAcpSessionState();
  unsupState.sessionId = 's-unsup';
  unsupState.configOptions = [{ id: 'mode', currentValue: 'mode-1', options: modes36 }];
  unsupState.configObserved['mode'] = 'mode-1';
  let unsupRpc = 0;
  await applyAcpSessionConfig(
    makeMockTransport(async () => {
      unsupRpc += 1;
      return {};
    }),
    unsupState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  assert.equal(unsupRpc, 0);
  const unsupDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: unsupState })?.mode;
  assert.equal(unsupDiag?.decision, 'readonly_option_unsupported');
  assert.equal(unsupDiag?.runtimeDrifted, false);
  assert.equal(unsupDiag?.status, 'unsupported');
  assert.equal(unsupDiag?.allowedValues?.length, 32);
  assert.equal(unsupDiag?.allowedValuesTruncated, true);
  assert.equal(unsupDiag?.allowedValuesTotal, 36);

  // 3. option_missing / rpc_failed（终值巧合匹配绝不掩盖）/ observed_mismatch
  const missingState = createAcpSessionState();
  missingState.sessionId = 's-missing';
  await applyAcpSessionConfig(makeMockTransport(async () => ({})), missingState, {
    mode: 'auto',
    readonlyModePolicy: true,
  });
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: missingState })?.mode?.decision, 'option_missing');

  const rpcFailState = createAcpSessionState();
  rpcFailState.sessionId = 's-rpc-fail';
  rpcFailState.configOptions = [
    { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] },
  ];
  rpcFailState.configObserved['mode'] = 'auto';
  await applyAcpSessionConfig(
    makeMockTransport(async () => {
      throw new Error('rpc boom');
    }),
    rpcFailState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const rpcFailDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: rpcFailState })?.mode;
  assert.equal(rpcFailDiag?.status, 'confirmed');
  assert.equal(rpcFailDiag?.decision, 'rpc_failed');
  assert.equal(rpcFailDiag?.runtimeDrifted, false);
  applyObservedConfigUpdate(rpcFailState, { configId: 'mode', value: 'default' });
  applyObservedConfigUpdate(rpcFailState, { configId: 'mode', value: 'auto' });
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: rpcFailState })?.mode?.decision, 'rpc_failed');
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: rpcFailState })?.mode?.runtimeDrifted, true);

  const mismatchState = createAcpSessionState();
  mismatchState.sessionId = 's-mismatch';
  mismatchState.configOptions = [
    { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] },
  ];
  await applyAcpSessionConfig(
    makeMockTransport(async (_m, _p, opts) => {
      const res = { configId: 'mode', value: 'default' };
      opts?.onResponse?.(res);
      return res;
    }),
    mismatchState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const mismatchDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: mismatchState })?.mode;
  assert.equal(mismatchDiag?.status, 'mismatch');
  assert.equal(mismatchDiag?.decision, 'observed_mismatch');
  assert.equal(mismatchDiag?.runtimeDrifted, false);

  // 4. applied 且基线为 null（回包空对象 {}）：运行期确认请求值不漂移，偏离请求值才漂移
  const emptyAckState = createAcpSessionState();
  emptyAckState.sessionId = 's-empty-ack';
  emptyAckState.configOptions = [{ id: 'mode', options: [{ value: 'auto' }, { value: 'default' }] }];
  await applyAcpSessionConfig(makeMockTransport(async () => ({})), emptyAckState, {
    mode: 'auto',
    readonlyModePolicy: true,
  });
  assert.equal(emptyAckState.modeDecision, 'applied');
  applyObservedConfigUpdate(emptyAckState, { configOptions: [{ id: 'mode', currentValue: 'auto' }] });
  assert.equal(emptyAckState.modeRuntimeDrifted, false);
  applyObservedConfigUpdate(emptyAckState, { configOptions: [{ id: 'mode', currentValue: 'default' }] });
  assert.equal(emptyAckState.modeRuntimeDrifted, true);

  // 5. 对外紧凑投影白名单零泄漏：queries-row-mappers 与 wait-projection 严禁透出 decision / runtimeDrifted
  const internalBinding = {
    configDiagnostics: {
      mode: {
        requested: 'accept-edits',
        observed: 'default',
        status: 'mismatch' as const,
        allowedValues: ['default', 'plan', 'accept-edits'],
        decision: 'readonly_skipped' as const,
        runtimeDrifted: true,
      },
    },
  };
  const storeObs = extractRunObservabilitySummary({ binding_json: JSON.stringify(internalBinding) });
  assert.ok(storeObs.configDiagnostics?.mode);
  assert.equal('decision' in storeObs.configDiagnostics.mode, false);
  assert.equal('runtimeDrifted' in storeObs.configDiagnostics.mode, false);

  const waitItem = projectRunWaitItem({
    ref: 'run-proj-1',
    runId: 'run-proj-1',
    isFinalVerify: false,
    outcome: {
      ok: true,
      data: {
        runId: 'run-proj-1',
        caseId: 'case-proj-1',
        segment: 1,
        memberId: 'm1',
        adapter: 'agy-acp',
        purpose: 'review',
        access: 'read',
        status: 'completed',
        reason: 'end_turn',
        isUnresolvedUnknown: false,
        configDiagnostics: internalBinding.configDiagnostics,
      } as Parameters<typeof projectRunWaitItem>[0]['outcome'] extends { ok: true; data: infer T } ? T : never,
    },
  });
  assert.equal(waitItem.state, 'settled');
  if (waitItem.state === 'settled') {
    assert.ok(waitItem.configDiagnostics?.mode);
    assert.equal('decision' in waitItem.configDiagnostics.mode, false);
    assert.equal('runtimeDrifted' in waitItem.configDiagnostics.mode, false);
  }
});

test('Wave 2（返工 #738）：同步 onResponse 防同批通知掩盖失配/漂移，且列表刷新未切模式保留 readonly_option_unsupported', async () => {
  const makeChunkTransport = (
    state: ReturnType<typeof createAcpSessionState>,
    echoValue: string,
    sameChunkUpdates: readonly Record<string, unknown>[],
  ): AcpTransport =>
    ({
      request: async <T>(
        _method: string,
        _params: Record<string, unknown>,
        opts?: { readonly onResponse?: (raw: unknown) => void },
      ): Promise<T> => {
        const res = { configId: 'mode', value: echoValue };
        // 严格模拟 JsonRpcTransport：先同步调用 onResponse，再同步派发同 stdout 数据块后续通知，最后才恢复 await
        opts?.onResponse?.(res);
        for (const update of sameChunkUpdates) {
          applyObservedConfigUpdate(state, update);
        }
        return res as T;
      },
    }) as unknown as AcpTransport;

  // 1. 回包 default + 同批通知 auto：保留 observed_mismatch 与 runtimeDrifted=true，且写轮启前阻断 mode_unsupported
  const roMaskState = createAcpSessionState();
  roMaskState.sessionId = 's-ro-mask';
  roMaskState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] }];
  await applyAcpSessionConfig(
    makeChunkTransport(roMaskState, 'default', [{ configId: 'mode', currentValue: 'auto' }]),
    roMaskState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const roMaskDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: roMaskState })?.mode;
  assert.equal(roMaskDiag?.decision, 'observed_mismatch');
  assert.equal(roMaskDiag?.runtimeDrifted, true);
  assert.equal(roMaskDiag?.status, 'confirmed');

  const wrMaskState = createAcpSessionState();
  wrMaskState.sessionId = 's-wr-mask';
  wrMaskState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] }];
  await assert.rejects(
    () =>
      applyAcpSessionConfig(
        makeChunkTransport(wrMaskState, 'default', [{ configId: 'mode', currentValue: 'auto' }]),
        wrMaskState,
        { mode: 'auto', requireWriteModeReady: true, readonlyModePolicy: false },
      ),
    (err: unknown) => (err as { reason?: string }).reason === 'mode_unsupported',
  );
  assert.throws(
    () => assertAcpWriteModeReady(wrMaskState, undefined, 'auto'),
    (err: unknown) => (err as { reason?: string }).reason === 'mode_unsupported',
  );

  // 2. 相邻场景：回包 auto + 同批通知 auto -> 正常 applied、runtimeDrifted=false 且通过写校验
  const wrOkState = createAcpSessionState();
  wrOkState.sessionId = 's-wr-ok';
  wrOkState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] }];
  await applyAcpSessionConfig(
    makeChunkTransport(wrOkState, 'auto', [{ configId: 'mode', currentValue: 'auto' }]),
    wrOkState,
    { mode: 'auto', requireWriteModeReady: true, readonlyModePolicy: false },
  );
  const wrOkDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: wrOkState })?.mode;
  assert.equal(wrOkDiag?.decision, 'applied');
  assert.equal(wrOkDiag?.runtimeDrifted, false);
  assert.doesNotThrow(() => assertAcpWriteModeReady(wrOkState, undefined, 'auto'));

  // 3. 同批 auto -> default -> auto 漂移不得遗失
  const flapState = createAcpSessionState();
  flapState.sessionId = 's-flap';
  flapState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] }];
  await applyAcpSessionConfig(
    makeChunkTransport(flapState, 'auto', [
      { configId: 'mode', currentValue: 'default' },
      { configId: 'mode', currentValue: 'auto' },
    ]),
    flapState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const flapDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: flapState })?.mode;
  assert.equal(flapDiag?.decision, 'applied');
  assert.equal(flapDiag?.runtimeDrifted, true);

  // 4. readonly_option_unsupported 协商后运行期刷新可选列表纳入 auto 但实测仍保持 default -> status='mismatch'、decision 不变、runtimeDrifted=false
  const refreshState = createAcpSessionState();
  refreshState.sessionId = 's-refresh';
  refreshState.configOptions = [
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }] },
  ];
  refreshState.configObserved['mode'] = 'default';
  await applyAcpSessionConfig(
    makeChunkTransport(refreshState, 'auto', []),
    refreshState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  applyObservedConfigUpdate(refreshState, {
    configId: 'mode',
    currentValue: 'default',
    options: [{ value: 'default' }, { value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }],
  });
  const refreshDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: refreshState })?.mode;
  assert.equal(refreshDiag?.decision, 'readonly_option_unsupported');
  assert.equal(refreshDiag?.runtimeDrifted, false);
  assert.equal(refreshDiag?.status, 'mismatch');
  applyObservedConfigUpdate(refreshState, { configId: 'mode', currentValue: 'auto' });
  assert.equal(buildAcpConfigDiagnosticsSnapshot({ sessionState: refreshState })?.mode?.runtimeDrifted, true);
});

test('Wave 2（二轮返工 #743）：空成功回包 {} 不误判旧模式、RPC 错误后同批漂移保留与运行期清空 options 隔离', async () => {
  // 1. 初始 default，写轮请求 auto，回包空对象 {}，同批随后通知确认 auto -> applied + runtimeDrifted=false 且通过写校验
  const emptyAckWrState = createAcpSessionState();
  emptyAckWrState.sessionId = 's-empty-wr';
  emptyAckWrState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'auto' }, { value: 'default' }] }];
  emptyAckWrState.configObserved['mode'] = 'default';
  await applyAcpSessionConfig(
    ({
      request: async <T>(
        _m: string,
        _p: Record<string, unknown>,
        opts?: { readonly onResponse?: (raw: unknown) => void },
      ): Promise<T> => {
        const res = {};
        opts?.onResponse?.(res);
        applyObservedConfigUpdate(emptyAckWrState, { configId: 'mode', currentValue: 'auto' });
        return res as T;
      },
    }) as unknown as AcpTransport,
    emptyAckWrState,
    { mode: 'auto', requireWriteModeReady: true, readonlyModePolicy: false },
  );
  assert.deepEqual(buildAcpConfigDiagnosticsSnapshot({ sessionState: emptyAckWrState })?.mode, {
    requested: 'auto',
    observed: 'auto',
    status: 'confirmed',
    allowedValues: ['auto', 'default'],
    decision: 'applied',
    runtimeDrifted: false,
  });
  assert.doesNotThrow(() => assertAcpWriteModeReady(emptyAckWrState, undefined, 'auto'));

  // 2. 初始 auto，设值 RPC 返回错误，同批随后通知 default -> auto -> 同步保留 rpc_failed + runtimeDrifted=true
  const rpcErrFlapState = createAcpSessionState();
  rpcErrFlapState.sessionId = 's-rpc-err-flap';
  rpcErrFlapState.configOptions = [{ id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] }];
  rpcErrFlapState.configObserved['mode'] = 'auto';
  await applyAcpSessionConfig(
    ({
      request: async <T>(
        _m: string,
        _p: Record<string, unknown>,
        opts?: { readonly onErrorResponse?: (err: Error) => void },
      ): Promise<T> => {
        const err = new Error('mode set rejected');
        opts?.onErrorResponse?.(err);
        applyObservedConfigUpdate(rpcErrFlapState, { configId: 'mode', currentValue: 'default' });
        applyObservedConfigUpdate(rpcErrFlapState, { configId: 'mode', currentValue: 'auto' });
        throw err;
      },
    }) as unknown as AcpTransport,
    rpcErrFlapState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const rpcErrFlapDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: rpcErrFlapState })?.mode;
  assert.equal(rpcErrFlapDiag?.decision, 'rpc_failed');
  assert.equal(rpcErrFlapDiag?.runtimeDrifted, true);
  assert.equal(rpcErrFlapDiag?.status, 'confirmed');

  // 2b. 相邻场景：仅收到 RPC 错误且模式未动 -> rpc_failed + runtimeDrifted=false
  const rpcErrStableState = createAcpSessionState();
  rpcErrStableState.sessionId = 's-rpc-err-stable';
  rpcErrStableState.configOptions = [{ id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] }];
  rpcErrStableState.configObserved['mode'] = 'auto';
  await applyAcpSessionConfig(
    ({
      request: async <T>(
        _m: string,
        _p: Record<string, unknown>,
        opts?: { readonly onErrorResponse?: (err: Error) => void },
      ): Promise<T> => {
        const err = new Error('mode set rejected');
        opts?.onErrorResponse?.(err);
        throw err;
      },
    }) as unknown as AcpTransport,
    rpcErrStableState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  const rpcErrStableDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: rpcErrStableState })?.mode;
  assert.equal(rpcErrStableDiag?.decision, 'rpc_failed');
  assert.equal(rpcErrStableDiag?.runtimeDrifted, false);

  // 3. 协商时完整列表为 [default, plan]，运行期清空 options: [] -> allowedValues 省略但协商证据 decision 仍保持 readonly_option_unsupported 且 runtimeDrifted=false
  const clearOptsState = createAcpSessionState();
  clearOptsState.sessionId = 's-clear-opts';
  clearOptsState.configOptions = [{ id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] }];
  clearOptsState.configObserved['mode'] = 'default';
  await applyAcpSessionConfig(
    ({
      request: async () => {
        throw new Error('must not call set_config_option');
      },
    }) as unknown as AcpTransport,
    clearOptsState,
    { mode: 'auto', readonlyModePolicy: true },
  );
  applyObservedConfigUpdate(clearOptsState, { configId: 'mode', options: [] });
  const clearOptsDiag = buildAcpConfigDiagnosticsSnapshot({ sessionState: clearOptsState })?.mode;
  assert.deepEqual(clearOptsDiag, {
    requested: 'auto',
    observed: 'default',
    status: 'mismatch',
    decision: 'readonly_option_unsupported',
    runtimeDrifted: false,
  });
});
