// tests/unit/drivers/wave2-observability-and-policy.test.ts — Wave 2 跨驱动观测契约、Codex 对象态 sandbox、ACP 策略诊断与 Hermes 三态 Gateway 单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIG_DIAGNOSTICS_MAX_ALLOWED_VALUES,
  CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS,
  clipAllowedValuesForDisplay,
  isConfigVerificationStatus,
  isHermesGatewayState,
  sanitizeRunLiveness,
} from '@ovsr/protocol';
import {
  applyObservedConfigUpdate,
  buildAcpConfigDiagnosticsSnapshot,
  buildAcpSessionBinding,
  buildCodexCurrentBinding,
  classifyHermesGatewayEvidence,
  createAcpSessionState,
  decodeCodexSandboxValue,
  detectHermesGatewayEvidence,
  mergeCodexObservedFromPayload,
  mergeHermesGatewayState,
  type CodexObservedState,
} from '@ovsr/drivers';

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
