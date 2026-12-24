// tests/unit/drivers/registry-and-usage.test.ts — 驱动注册表、能力交集与 Wire usageSummary 单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  AgyWireUsageTracker,
  DriverRegistry,
  STATIC_DRIVER_CAPABILITIES,
  createDefaultDriverRegistry,
  createFakeDriver,
  getDriverCapabilities,
  intersectCapabilities,
} from '@ovsr/drivers';

test('DriverRegistry 维护三平级静态能力表，拒绝空白/重复 ID 并归一化 probe/probeAll', async () => {
  const registry = createDefaultDriverRegistry();
  assert.equal(registry.list().length, 3);
  assert.deepEqual(STATIC_DRIVER_CAPABILITIES['agy-acp'], {
    adapter: 'agy-acp',
    role: 'acp',
    stop: 'process',
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none',
    defaultMemoryScope: null,
  });
  assert.deepEqual(STATIC_DRIVER_CAPABILITIES['codex-gpt'], {
    adapter: 'codex-gpt',
    role: 'gpt',
    stop: 'external',
    inlinePeer: false,
    resumeSession: true,
    supportsImages: false,
    supportsWorktree: true,
    memoryIsolation: 'none',
    defaultMemoryScope: null,
  });
  assert.deepEqual(STATIC_DRIVER_CAPABILITIES['hermes-acp'], {
    adapter: 'hermes-acp',
    role: 'hermes',
    stop: 'protocol',
    inlinePeer: true,
    resumeSession: true,
    supportsImages: false,
    supportsWorktree: true,
    memoryIsolation: 'session_rules',
    defaultMemoryScope: 'case',
  });

  // 拒绝空白与重复注册
  assert.throws(
    () =>
      registry.register({
        id: '   ' as 'agy-acp',
        label: 'bad',
        transport: 'acp',
        implemented: false,
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
  );
  assert.throws(
    () =>
      registry.register({
        id: 'agy-acp',
        label: 'dup',
        transport: 'acp',
        implemented: false,
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
  );

  // 未实现驱动 probe 返回 not_implemented，未知驱动返回 driver_not_found
  const agyUnimpl = await registry.probe('agy-acp');
  assert.equal(agyUnimpl.available, false);
  assert.equal(agyUnimpl.reason, 'not_implemented');
  assert.equal(agyUnimpl.capabilities.supportsImages, true);

  const missing = await registry.probe('unknown-driver');
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'driver_not_found');

  // 异常 probe 转为不可用
  const baseFake = createFakeDriver({ id: 'agy-acp' });
  const explodingAdapter = {
    id: 'agy-acp',
    label: baseFake.label,
    transport: baseFake.transport,
    implemented: true as const,
    capabilities: baseFake.capabilities,
    start: (ctx: Parameters<typeof baseFake.start>[0]) => baseFake.start(ctx),
    async probe() {
      throw new Error('probe exploded');
    },
  };
  registry.registerAdapter(explodingAdapter);
  const exploded = await registry.probe('agy-acp');
  assert.equal(exploded.available, false);
  assert.equal(exploded.reason, 'probe_error');
  assert.ok(exploded.warnings[0]?.includes('probe exploded'));

  const all = await registry.probeAll();
  assert.deepEqual(Object.keys(all).sort(), ['agy-acp', 'codex-gpt', 'hermes-acp']);
});

test('resolveEffectiveCapabilities 布尔只收窄、冲突取 null/none、不满足返 capability_unsupported 与推荐候选不自动换档', () => {
  const staticCodex = getDriverCapabilities('codex-gpt');
  // 探测企图放宽 supportsImages 必须被忽略并告警；stop/memoryIsolation 冲突取 null/none
  const narrowed = intersectCapabilities(staticCodex, {
    supportsImages: true,
    resumeSession: false,
    stop: 'process',
    memoryIsolation: 'session_rules',
  });
  assert.equal(narrowed.capabilities.supportsImages, false);
  assert.equal(narrowed.capabilities.resumeSession, false);
  assert.equal(narrowed.capabilities.stop, null);
  assert.equal(narrowed.capabilities.memoryIsolation, 'none');
  assert.equal(narrowed.capabilities.defaultMemoryScope, null);
  assert.ok(narrowed.warnings.some((w) => w.includes('widening_ignored')));
  assert.ok(narrowed.warnings.some((w) => w.includes('stop_conflict')));
  assert.ok(narrowed.warnings.some((w) => w.includes('memoryIsolation_conflict')));

  const registry = createDefaultDriverRegistry();
  // codex-gpt 不支持图片 -> 报 capability_unsupported，候选推荐 agy-acp，严禁自动替换 adapter
  const res = registry.resolveEffectiveCapabilities('codex-gpt', {
    required: { supportsImages: true },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'capability_unsupported');
  assert.equal(res.capabilities.adapter, 'codex-gpt');
  assert.deepEqual(res.unsatisfied, ['supportsImages']);
  assert.deepEqual(res.candidates, ['agy-acp']);

  // hermes-acp 满足 memoryIsolation: session_rules
  const hermesOk = registry.resolveEffectiveCapabilities('hermes-acp', {
    required: { memoryIsolation: 'session_rules', inlinePeer: true },
  });
  assert.equal(hermesOk.ok, true);
  assert.deepEqual(hermesOk.unsatisfied, []);

  // 未注册 ID 必须返回 ok: false + driver_not_found；重复 warnings 自动去重
  const unreg = registry.resolveEffectiveCapabilities('nonexistent-driver');
  assert.equal(unreg.ok, false);
  assert.equal(unreg.reason, 'driver_unavailable');
  assert.deepEqual(unreg.unsatisfied, ['driver_not_found']);

  const dedup = registry.resolveEffectiveCapabilities('codex-gpt', {
    probeResult: {
      id: 'codex-gpt',
      available: true,
      reason: null,
      warnings: ['capability_resumeSession_narrowed'],
      capabilities: { ...staticCodex, resumeSession: false },
    },
  });
  assert.equal(
    dedup.warnings.filter((w) => w === 'capability_resumeSession_narrowed').length,
    1,
    'warnings 不得重复',
  );
});

test('AgyWireUsageTracker 绝不伪造缺失 0、支持单调回退保护、acp_wire_partial 与保守 cacheDropCount', () => {
  // 1. 两侧均无有效字段 -> 返回 undefined
  const emptyTracker = new AgyWireUsageTracker();
  assert.equal(emptyTracker.finalize(undefined), undefined);
  assert.equal(emptyTracker.finalize({ inputTokens: -5, outputTokens: Number.NaN }), undefined);

  // 2. 缺失字段必须省略（保留真实 0）
  const partialTracker = new AgyWireUsageTracker();
  partialTracker.observeUpdate({
    sessionUpdate: 'usage_update',
    used: 4096,
    _meta: {
      antigravity: {
        turnUsage: {
          inputTokens: 1000,
          cachedReadTokens: 0,
          outputTokens: 250,
        },
      },
    },
  });
  const partial = partialTracker.finalize(undefined)!;
  assert.equal(partial.source, 'acp_wire_partial');
  assert.equal(partial.inputTokens, 1000);
  assert.equal(partial.cachedReadTokens, 0);
  assert.equal(partial.outputTokens, 250);
  assert.equal('thoughtTokens' in partial, false, '缺失 thoughtTokens 绝不得伪造 0');
  assert.equal('cachedWriteTokens' in partial, false, '缺失 cachedWriteTokens 绝不得伪造 0');
  assert.equal('totalTokens' in partial, false, '缺失 totalTokens 绝不得伪造 0');
  assert.equal(partial.maxContextTokens, 4096);
  assert.equal(partial.steps, 1);
  assert.equal(partial.cacheHitRate, 0);
  assert.equal(partial.firstStepCacheHitRate, 0);

  // 3. 多步命中 + 掉缓存 + 回退帧重置不计步骤 + 终帧优先
  const multi = new AgyWireUsageTracker();
  multi.observeUpdate({
    sessionUpdate: 'usage_update',
    used: 2000,
    _meta: { antigravity: { turnUsage: { inputTokens: 200, cachedReadTokens: 800, outputTokens: 100 } } },
  });
  // 第 2 步：input +300，cachedRead 持平 800 -> 可证实掉缓存 1 次
  multi.observeUpdate({
    sessionUpdate: 'usage_update',
    used: 5500,
    _meta: { antigravity: { turnUsage: { inputTokens: 500, cachedReadTokens: 800, outputTokens: 200 } } },
  });
  // 异常回退帧：input 倒退 -> 重置基准，不增加 steps
  multi.observeUpdate({
    sessionUpdate: 'usage_update',
    used: 1000,
    _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 100, outputTokens: 50 } } },
  });
  const finalRes = multi.finalize({
    inputTokens: 500,
    cachedReadTokens: 800,
    outputTokens: 200,
    totalTokens: 1500,
  })!;
  assert.equal(finalRes.source, 'acp_wire');
  assert.equal(finalRes.steps, 2);
  assert.equal(finalRes.maxContextTokens, 5500);
  assert.equal(finalRes.firstStepCacheHitRate, 0.8);
  assert.equal(finalRes.cacheHitRate, 0.6154);
  assert.equal(finalRes.cacheDropCount, 1);

  // 4. 终帧存在未观测尾步时，禁止误报 cacheDropCount: 0
  const tailTracker = new AgyWireUsageTracker();
  tailTracker.observeUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 400, outputTokens: 50 } } },
  });
  tailTracker.observeUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 150, cachedReadTokens: 900, outputTokens: 100 } } },
  });
  const tailSummary = tailTracker.finalize({
    inputTokens: 500,
    cachedReadTokens: 900,
    outputTokens: 300,
  })!;
  assert.equal(tailSummary.source, 'acp_wire');
  assert.equal('cacheDropCount' in tailSummary, false, '终帧含未观测尾步时严禁误报掉缓存 0');

  // 5. tool_call 携带 _meta.antigravity.turnUsage 绝不计入用量；首帧缺 inputTokens 次帧首现必须省略 cacheDropCount
  const strictTracker = new AgyWireUsageTracker();
  strictTracker.observeUpdate({
    sessionUpdate: 'tool_call',
    _meta: { antigravity: { turnUsage: { inputTokens: 9999, outputTokens: 9999 } } },
  });
  assert.equal(strictTracker.finalize(undefined), undefined, '非 usage_update 帧严禁计入用量');

  strictTracker.observeUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { cachedReadTokens: 500, outputTokens: 10 } } },
  });
  strictTracker.observeUpdate({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage: { inputTokens: 300, cachedReadTokens: 500, outputTokens: 20 } } },
  });
  const ambigSummary = strictTracker.finalize({
    inputTokens: 300,
    cachedReadTokens: 500,
    outputTokens: 20,
  })!;
  assert.equal(
    'cacheDropCount' in ambigSummary,
    false,
    '首帧缺 inputTokens 次帧首次提供时归属不清，严禁误报 cacheDropCount: 0',
  );
});
