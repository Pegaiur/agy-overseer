// tests/unit/protocol/execution-summary.test.ts — ExecutionSummary 单源三态解析、三驱动矩阵与 UI 适配等价回归

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveExecutionSummary,
  type ExecutionSummary,
} from '@ovsr/protocol';
import {
  resolveExecutionSummary as resolveExecutionSummaryFromUiEntry,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';
import { resolveRunExecutionSpecs } from '../../../packages/ui/src/formatters.ts';

function makeBoardRun(overrides: Partial<BoardRunProjection> = {}): BoardRunProjection {
  return {
    id: 'run-es-1',
    runId: 'run-es-1',
    caseId: 'case-es-1',
    segment: 1,
    triggerPostId: null,
    memberId: 'm1',
    workspaceId: null,
    adapter: 'agy-acp',
    purpose: 'research',
    access: 'read',
    instanceId: 'sc-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: null,
    result: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z',
    updatedAt: '2026-01-01T00:00:02.000Z',
    endedAt: '2026-01-01T00:00:02.000Z',
    releasedAt: null,
    projectId: 'proj-1',
    conversationId: null,
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: null,
    reportPreview: null,
    reportTruncated: false,
    hasReport: false,
    hasDiff: false,
    reportBytes: 0,
    diffBytes: 0,
    reportPath: null,
    diffPath: null,
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

test('ExecutionSummary：@ovsr/protocol 与 @ovsr/protocol/ui 导出同一零依赖单源函数', () => {
  assert.equal(resolveExecutionSummary, resolveExecutionSummaryFromUiEntry);
});

test('ExecutionSummary：三驱动（agy-acp / codex-gpt / hermes-acp）正常 requested/observed 解析矩阵', () => {
  // 1. agy-acp：binding.config.requested / binding.config.observed（thought_level）
  const agy = resolveExecutionSummary({
    adapter: 'agy-acp',
    input: { model: 'input-model', thoughtLevel: 'low' },
    execution: { model: 'exec-model', effort: 'medium' },
    binding: {
      config: {
        requested: { model: 'gemini-3-pro', thought_level: 'high' },
        observed: { model: 'gemini-3-pro-preview', thought_level: 'high' },
      },
    },
  });
  assert.deepEqual(agy, {
    adapter: 'agy-acp',
    requested: { model: 'gemini-3-pro', effort: 'high' },
    observed: { model: 'gemini-3-pro-preview', effort: 'high' },
  } satisfies ExecutionSummary);

  // 2. codex-gpt：binding.requested / binding.observed（effort）
  const codex = resolveExecutionSummary({
    adapter: 'codex-gpt',
    execution: { model: 'gpt-5.3-codex', effort: 'medium' },
    binding: {
      requested: { model: 'gpt-5.4', effort: 'xhigh' },
      observed: { model: 'gpt-5.4', effort: 'xhigh' },
      model: 'gpt-5.4',
      reasoningEffort: 'xhigh',
    },
  });
  assert.deepEqual(codex, {
    adapter: 'codex-gpt',
    requested: { model: 'gpt-5.4', effort: 'xhigh' },
    observed: { model: 'gpt-5.4', effort: 'xhigh' },
  });

  // 3. hermes-acp：execution.observed 优先于 binding.observed 与 binding.config.observed
  const hermes = resolveExecutionSummary({
    adapter: 'hermes-acp',
    input: { model: 'hermes-in', effort: 'medium' },
    execution: {
      model: 'hermes-exec',
      observed: { model: 'claude-sonnet-4', effort: 'high' },
    },
    binding: {
      observed: { model: 'older-model', effort: 'low' },
      config: {
        requested: { model: 'hermes-req', thought_level: 'max' },
        observed: { model: 'oldest-model', thought_level: 'low' },
      },
    },
  });
  assert.deepEqual(hermes, {
    adapter: 'hermes-acp',
    requested: { model: 'hermes-req', effort: 'max' },
    observed: { model: 'claude-sonnet-4', effort: 'high' },
  });
});

test('ExecutionSummary：显式 null 立即终止回退（守住 Codex model/rerouted 清空 observed.effort = null 防复活）', () => {
  // Codex model/rerouted 场景：binding.observed.effort 显式置 null，即使旧 binding.reasoningEffort 残留仍须返 null
  const rerouted = resolveExecutionSummary({
    adapter: 'codex-gpt',
    input: { model: 'gpt-5.4', thoughtLevel: 'xhigh' },
    execution: { model: 'gpt-5.4', effort: 'xhigh' },
    binding: {
      requested: { model: null, effort: null },
      observed: { model: 'gpt-5.4-mini', effort: null },
      config: {
        requested: { model: 'should-not-fallback', effort: 'should-not-fallback' },
        observed: { model: 'should-not-fallback', effort: 'high' },
      },
      model: 'gpt-5.4',
      reasoningEffort: 'xhigh',
    },
  });
  assert.deepEqual(rerouted, {
    adapter: 'codex-gpt',
    requested: { model: null, effort: null },
    observed: { model: 'gpt-5.4-mini', effort: null },
  });

  // execution.observed.model 显式 null 同样立即终止，不向 binding.observed / binding.model 兜底
  const clearedModel = resolveExecutionSummary({
    adapter: 'agy-acp',
    execution: { observed: { model: null, thought_level: null } },
    binding: {
      observed: { model: 'stale-model', thought_level: 'high' },
      model: 'stale-top-model',
    },
  });
  assert.deepEqual(clearedModel.observed, { model: null, effort: null });

  // 已定义但无效值（纯空白字符串 / 非字符串）同样归 null 并终止回退，严禁复活旧镜像
  const blankAndInvalid = resolveExecutionSummary({
    adapter: 'codex-gpt',
    execution: { observed: { model: '   ', effort: 42 as unknown as string } },
    binding: {
      observed: { model: 'stale-obs-model', effort: 'high' },
      model: 'stale-top-model',
      reasoningEffort: 'xhigh',
    },
  });
  assert.deepEqual(blankAndInvalid.observed, { model: null, effort: null });
});

test('ExecutionSummary：历史镜像 binding.reasoningEffort 兜底严格限定 codex-gpt，未观测一律返回 null 绝不回填 requested', () => {
  // codex-gpt 无 observed 对象时允许回退 binding.reasoningEffort 与 binding.model
  const codexLegacy = resolveExecutionSummary({
    adapter: 'codex-gpt',
    input: { model: 'req-model', thoughtLevel: 'low' },
    binding: {
      model: 'gpt-5.2-codex',
      reasoningEffort: 'high',
    },
  });
  assert.deepEqual(codexLegacy, {
    adapter: 'codex-gpt',
    requested: { model: 'req-model', effort: 'low' },
    observed: { model: 'gpt-5.2-codex', effort: 'high' },
  });

  // 非 codex-gpt（agy-acp / hermes-acp）严禁读取顶层 binding.reasoningEffort
  for (const adapter of ['agy-acp', 'hermes-acp'] as const) {
    const nonCodex = resolveExecutionSummary({
      adapter,
      execution: { model: 'req-only-model', effort: 'high' },
      binding: { reasoningEffort: 'xhigh' },
    });
    assert.deepEqual(nonCodex, {
      adapter,
      requested: { model: 'req-only-model', effort: 'high' },
      observed: { model: null, effort: null },
    });
  }

  // 仅 requested 无任何观测：observed 必须为 null/null，严禁以 requested 冒充
  const unObserved = resolveExecutionSummary({
    adapter: 'codex-gpt',
    input: { model: 'gpt-5.4', effort: 'xhigh' },
    execution: { model: 'gpt-5.4', effort: 'xhigh' },
    binding: { requested: { model: 'gpt-5.4', effort: 'xhigh' } },
  });
  assert.deepEqual(unObserved.observed, { model: null, effort: null });
});

test('UI resolveRunExecutionSpecs：薄适配严格等价于 resolveExecutionSummary（null -> 默认 / —）', () => {
  const cases: readonly BoardRunProjection[] = [
    makeBoardRun({
      adapter: 'agy-acp',
      input: { model: 'gemini-3-pro', thoughtLevel: 'high' },
      binding: {},
    }),
    makeBoardRun({
      adapter: 'codex-gpt',
      binding: {
        requested: { model: null, effort: null },
        observed: { model: 'gpt-5.4-mini', effort: null },
        reasoningEffort: 'xhigh',
      },
    }),
    makeBoardRun({
      adapter: 'codex-gpt',
      binding: {
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
      },
    }),
    makeBoardRun({
      adapter: 'hermes-acp',
      binding: {
        reasoningEffort: 'high',
        config: {
          requested: { model: 'hermes-m', thought_level: 'max' },
          observed: { model: 'hermes-obs-m', thought_level: 'high' },
        },
      },
    }),
  ];

  for (const run of cases) {
    const summary = resolveExecutionSummary({
      adapter: run.adapter,
      input: run.input,
      execution: run.execution,
      binding: run.binding,
    });
    const uiSpecs = resolveRunExecutionSpecs(run);
    assert.deepEqual(uiSpecs, {
      requestedModel: summary.requested.model ?? '默认',
      observedModel: summary.observed.model ?? '—',
      requestedEffort: summary.requested.effort,
      observedEffort: summary.observed.effort,
    });
  }
});
