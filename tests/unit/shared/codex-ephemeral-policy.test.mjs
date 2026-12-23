// tests/unit/shared/codex-ephemeral-policy.test.mjs — 纯可移植单测：
// 覆盖 resolveCodexEphemeralPolicy 策略矩阵、shouldDefaultCodexEphemeral 建案边界与三态 ephemeral 幂等规范意图。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCanonicalIntentForIdempotency,
  normalizeDispatchToCaseStart,
  parseCaseInput,
  resolveCodexEphemeralPolicy,
  shouldDefaultCodexEphemeral,
} from '../../../src/shared/case.mjs';
import { isEphemeralRun } from '../../../src/shared/contract.mjs';

test('resolveCodexEphemeralPolicy：强制隔离轮、默认临时、显式三态、旧案兼容、salon/作者与非 codex-gpt 矩阵', () => {
  const cases = [
    // 非 codex-gpt 一律不受影响
    {
      name: 'agy-acp 新建 default-ephemeral consult 不受误伤',
      args: { template: 'consult', caseConfig: { codexDefaultEphemeral: true }, adapter: 'agy-acp', runInput: { phase: 'consult' } },
      expect: { isCodex: false, ephemeral: false, isolated: false, suppressCaseThreadId: false },
    },
    {
      name: 'hermes-acp 新建 default-ephemeral single 不受误伤',
      args: { template: 'single', caseConfig: { codexDefaultEphemeral: true }, adapter: 'hermes-acp', runInput: { phase: 'single' } },
      expect: { isCodex: false, ephemeral: false, isolated: false, suppressCaseThreadId: false },
    },
    // 强制隔离轮：即使显式传 ephemeral: false 也不得解除红线
    {
      name: 'review_loop.review 显式 ephemeral:false 仍强制临时',
      args: {
        template: 'review_loop',
        caseConfig: { ephemeral: false, threadId: 'thr-cfg' },
        adapter: 'codex-gpt',
        runInput: { phase: 'review', ephemeral: false, turnContext: { stage: 'review' } },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'review' } },
      },
      expect: { ephemeral: true, isolated: true, isBlindIsolated: true, suppressCaseThreadId: true },
    },
    {
      name: '独立盲审 consult 显式 ephemeral:false 仍强制临时',
      args: {
        template: 'consult',
        caseConfig: { independentReview: true, ephemeral: false, threadId: 'thr-cfg' },
        adapter: 'codex-gpt',
        runInput: { phase: 'consult', ephemeral: false, turnContext: { stage: 'consult' } },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'consult' } },
      },
      expect: { ephemeral: true, isolated: true, isBlindIsolated: true, suppressCaseThreadId: true },
    },
    {
      name: 'salon_blind 显式重试即使 ephemeral:false 仍强制临时',
      args: {
        template: 'salon',
        caseConfig: { ephemeral: false, threadId: 'thr-cfg' },
        adapter: 'codex-gpt',
        runInput: { phase: 'salon_blind', explicitReviewRetry: true, ephemeral: false, turnContext: { stage: 'salon_blind' } },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, explicitReviewRetry: true, phase: 'salon_blind' } },
      },
      expect: { ephemeral: true, isolated: true, isBlindIsolated: true, suppressCaseThreadId: true },
    },
    {
      name: 'ask_reply 即使 Case 显式 ephemeral:false 且运行级携带 threadId 仍强制临时隔离',
      args: {
        template: 'consult',
        caseConfig: { ephemeral: false, threadId: 'thr-cfg' },
        adapter: 'codex-gpt',
        runInput: { phase: 'ask_reply', ephemeral: false, threadId: 'thr-run-stray', turnContext: { stage: 'consult', via: 'ask_reply' } },
        triggerPost: { kind: 'ask', payload: { phase: 'ask_reply' } },
      },
      expect: { ephemeral: true, isolated: true, isAskReply: true, suppressCaseThreadId: true },
    },
    // 新建案 single 与普通非盲 consult 默认临时
    {
      name: '新建 single（codexDefaultEphemeral:true）默认临时',
      args: { template: 'single', caseConfig: { codexDefaultEphemeral: true }, adapter: 'codex-gpt', runInput: { turnContext: { stage: 'single' } } },
      expect: { ephemeral: true, defaultEphemeral: true, isolated: false, suppressCaseThreadId: true },
    },
    {
      name: '新建非盲 consult（codexDefaultEphemeral:true）默认临时',
      args: { template: 'consult', caseConfig: { independentReview: false, codexDefaultEphemeral: true }, adapter: 'codex-gpt', runInput: { phase: 'consult', turnContext: { stage: 'consult' } } },
      expect: { ephemeral: true, defaultEphemeral: true, isolated: false, suppressCaseThreadId: true },
    },
    {
      name: '新建非盲 consult 的 ask_return 跟随默认临时策略',
      args: { template: 'consult', caseConfig: { independentReview: false, codexDefaultEphemeral: true }, adapter: 'codex-gpt', runInput: { phase: 'ask_return', turnContext: { stage: 'consult', via: 'ask_return' } } },
      expect: { ephemeral: true, defaultEphemeral: true, isolated: false },
    },
    {
      name: '新建非盲 consult 的 handover 跟随默认临时策略',
      args: { template: 'consult', caseConfig: { independentReview: false, codexDefaultEphemeral: true }, adapter: 'codex-gpt', runInput: { phase: 'handover', turnContext: { stage: 'consult', via: 'handover' } } },
      expect: { ephemeral: true, defaultEphemeral: true, isolated: false },
    },
    // 显式 ephemeral: false 或 threadId 保持持久
    {
      name: 'single 显式 ephemeral:false 保持持久',
      args: { template: 'single', caseConfig: { ephemeral: false }, adapter: 'codex-gpt', runInput: { turnContext: { stage: 'single' } } },
      expect: { ephemeral: false, defaultEphemeral: false, suppressCaseThreadId: false },
    },
    {
      name: 'single 显式 threadId 保持持久',
      args: { template: 'single', caseConfig: { threadId: 'thr-1' }, adapter: 'codex-gpt', runInput: { turnContext: { stage: 'single' } } },
      expect: { ephemeral: false, defaultEphemeral: false, suppressCaseThreadId: false },
    },
    {
      name: 'runInput 同时含 ephemeral:true 与 threadId 时返回 ephemeral:false 与 reason=explicit_thread',
      args: { template: 'single', caseConfig: {}, adapter: 'codex-gpt', runInput: { ephemeral: true, threadId: 'thr-run-1', turnContext: { stage: 'single' } } },
      expect: { ephemeral: false, defaultEphemeral: false, suppressCaseThreadId: false, reason: 'explicit_thread' },
    },
    {
      name: '非盲 consult 显式 ephemeral:false 的 ask_return 保持持久',
      args: { template: 'consult', caseConfig: { independentReview: false, ephemeral: false }, adapter: 'codex-gpt', runInput: { phase: 'ask_return', turnContext: { stage: 'consult', via: 'ask_return' } } },
      expect: { ephemeral: false, defaultEphemeral: false },
    },
    // 旧案兼容（缺失 ephemeral 与 codexDefaultEphemeral）
    {
      name: '旧案非盲 consult（缺失 codexDefaultEphemeral 与 ephemeral）保持持久不断链',
      args: { template: 'consult', caseConfig: { independentReview: false }, adapter: 'codex-gpt', runInput: { phase: 'consult', turnContext: { stage: 'consult' } } },
      expect: { ephemeral: false, defaultEphemeral: false, reason: 'persistent_default' },
    },
    {
      name: '旧案 single（缺失 codexDefaultEphemeral 与 ephemeral）保持持久',
      args: { template: 'single', caseConfig: {}, adapter: 'codex-gpt', runInput: { turnContext: { stage: 'single' } } },
      expect: { ephemeral: false, defaultEphemeral: false, reason: 'persistent_default' },
    },
    // salon 与作者主线程
    {
      name: 'salon 正常首轮 salon_blind 省略 ephemeral 保持持久种子',
      args: {
        template: 'salon',
        caseConfig: {},
        adapter: 'codex-gpt',
        runInput: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } },
      },
      expect: { ephemeral: false, isBlindSeed: true, isBlindIsolated: false, suppressCaseThreadId: true },
    },
    {
      name: 'salon 正常首轮 salon_blind 显式 ephemeral:true 按临时执行',
      args: {
        template: 'salon',
        caseConfig: { ephemeral: true },
        adapter: 'codex-gpt',
        runInput: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } },
        triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } },
      },
      expect: { ephemeral: true, isBlindSeed: true, suppressCaseThreadId: true },
    },
    {
      name: 'salon 公开轮省略 ephemeral 默认持久',
      args: { template: 'salon', caseConfig: {}, adapter: 'codex-gpt', runInput: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } },
      expect: { ephemeral: false, isolated: false, isBlindSeed: false },
    },
    {
      name: 'salon 公开轮显式 ephemeral:true 按临时执行',
      args: { template: 'salon', caseConfig: { ephemeral: true }, adapter: 'codex-gpt', runInput: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } },
      expect: { ephemeral: true, isolated: false, suppressCaseThreadId: true },
    },
    {
      name: 'review_loop 作者主线程 implement/rework 省略 ephemeral 默认持久',
      args: { template: 'review_loop', caseConfig: {}, adapter: 'codex-gpt', runInput: { phase: 'implement', turnContext: { stage: 'implement' } } },
      expect: { ephemeral: false, isolated: false, isBlindIsolated: false },
    },
    {
      name: 'review_loop 作者主线程显式 ephemeral:true 按临时执行',
      args: { template: 'review_loop', caseConfig: { ephemeral: true }, adapter: 'codex-gpt', runInput: { phase: 'rework', turnContext: { stage: 'rework' } } },
      expect: { ephemeral: true, isolated: false, suppressCaseThreadId: true },
    },
    {
      name: 'review_loop 作者 rework 即使 Case 显式 ephemeral:false 保持持久，但 reviewer review 仍强制临时',
      args: { template: 'review_loop', caseConfig: { ephemeral: false }, adapter: 'codex-gpt', runInput: { phase: 'rework', turnContext: { stage: 'rework' } } },
      expect: { ephemeral: false, isolated: false, isBlindIsolated: false },
    },
  ];

  for (const row of cases) {
    const actual = resolveCodexEphemeralPolicy(row.args);
    for (const [k, v] of Object.entries(row.expect)) {
      assert.equal(actual[k], v, `${row.name} -> ${k}`);
    }
  }
});

test('shouldDefaultCodexEphemeral 建案判定与三态 ephemeral 规范意图互不等价', () => {
  assert.equal(shouldDefaultCodexEphemeral({ template: 'single' }), true);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'consult', independentReview: false }), true);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'consult', independentReview: true }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'single', ephemeral: false }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'single', ephemeral: true }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'single', threadId: 'thr-1' }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'consult', independentReview: false, ephemeral: false }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'consult', independentReview: false, threadId: 'thr-1' }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'salon' }), false);
  assert.equal(shouldDefaultCodexEphemeral({ template: 'review_loop' }), false);

  // parseCaseInput / normalizeDispatchToCaseStart / buildCanonicalIntentForIdempotency 保留三态
  const baseDispatch = { requestId: 'req-3s', projectId: 'p1', profile: 'gpt-expert', prompt: 'hi' };
  const baseCase = {
    action: 'start',
    requestId: 'req-3s',
    projectId: 'p1',
    template: 'single',
    brief: 'hi',
    members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
  };

  const dOmit = normalizeDispatchToCaseStart(baseDispatch);
  const dFalse = normalizeDispatchToCaseStart({ ...baseDispatch, ephemeral: false });
  const dTrue = normalizeDispatchToCaseStart({ ...baseDispatch, ephemeral: true });
  assert.equal('ephemeral' in dOmit, false);
  assert.equal(dFalse.ephemeral, false);
  assert.equal(dTrue.ephemeral, true);

  const cOmit = parseCaseInput(baseCase);
  const cFalse = parseCaseInput({ ...baseCase, ephemeral: false });
  const cTrue = parseCaseInput({ ...baseCase, ephemeral: true });
  assert.equal('ephemeral' in cOmit, false);
  assert.equal(cFalse.ephemeral, false);
  assert.equal(cTrue.ephemeral, true);

  const iOmit = buildCanonicalIntentForIdempotency(baseDispatch, { kind: 'dispatch' });
  const iFalse = buildCanonicalIntentForIdempotency({ ...baseDispatch, ephemeral: false }, { kind: 'dispatch' });
  const iTrue = buildCanonicalIntentForIdempotency({ ...baseDispatch, ephemeral: true }, { kind: 'dispatch' });
  const icOmit = buildCanonicalIntentForIdempotency(baseCase, { kind: 'case' });
  const icFalse = buildCanonicalIntentForIdempotency({ ...baseCase, ephemeral: false }, { kind: 'case' });
  const icTrue = buildCanonicalIntentForIdempotency({ ...baseCase, ephemeral: true }, { kind: 'case' });

  assert.equal(iOmit.canonical, icOmit.canonical);
  assert.equal(iFalse.canonical, icFalse.canonical);
  assert.equal(iTrue.canonical, icTrue.canonical);
  assert.notEqual(iOmit.canonical, iFalse.canonical);
  assert.notEqual(iFalse.canonical, iTrue.canonical);
  assert.notEqual(iOmit.canonical, iTrue.canonical);
});

test('isEphemeralRun 精确三态判定：覆盖 binding.sessionMode=ephemeral 与 binding.ephemeral=false 持久降级', () => {
  assert.equal(isEphemeralRun({ adapter: 'codex-gpt', binding: { sessionMode: 'ephemeral' } }), true);
  assert.equal(isEphemeralRun({ adapter: 'codex-gpt', binding: { ephemeral: true } }), true);
  assert.equal(isEphemeralRun({ adapter: 'codex-gpt', input: { ephemeral: true }, binding: {} }), true);
  assert.equal(isEphemeralRun({ adapter: 'codex-gpt', ephemeral: true }), true);
  assert.equal(
    isEphemeralRun({
      adapter: 'codex-gpt',
      ephemeral: true,
      input: { ephemeral: true },
      binding: { ephemeral: false, sessionMode: 'ephemeral', threadId: 'thr-persisted' },
    }),
    false,
    'binding.ephemeral === false 必须优先判为持久（覆盖 input/sessionMode/顶层标记）',
  );
  assert.equal(isEphemeralRun({ adapter: 'codex-gpt', binding: { threadId: 'thr-1' } }), false);
  assert.equal(isEphemeralRun({ adapter: 'agy-acp', binding: { sessionMode: 'ephemeral', ephemeral: true } }), false);
});
