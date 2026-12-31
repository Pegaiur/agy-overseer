// tests/unit/protocol/wave3-interaction-breaker.test.ts — Wave 3 共享双阈值熔断器与 RunLiveness 合并纯单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
  InteractionBreaker,
  MAX_INTERACTION_OPTION_KINDS,
  MAX_INTERACTION_TOOL_LABEL_CHARS,
  createInteractionBreaker,
  mergeRunLiveness,
  sanitizeInteractionDiagnostic,
  sanitizeInteractionOptionKinds,
  sanitizeInteractionSummary,
  sanitizeInteractionToolLabel,
} from '@ovsr/protocol';

test('InteractionBreaker 默认双阈值：连续 5 次不熔断、第 6 次触发连续熔断，熔断不可逆', () => {
  assert.equal(DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS, 5);
  assert.equal(DEFAULT_MAX_TOTAL_INTERACTION_DENIALS, 15);

  let tick = 1_700_000_000_000;
  const breaker = createInteractionBreaker({ now: () => (tick += 1_000) });
  assert.equal(breaker.hasActivity(), false);

  for (let i = 1; i <= 5; i += 1) {
    const res = breaker.recordDenial({ tool: 'item/commandExecution/requestApproval', isWrite: false });
    assert.equal(res.tripped, false);
    assert.equal(res.limitKind, undefined);
    assert.equal(res.consecutiveDenied, i);
    assert.equal(res.totalDenied, i);
    assert.equal(res.writeDenied, 0);
  }

  const r6 = breaker.recordDenial({ tool: 'item/fileChange/requestApproval', isWrite: true });
  assert.equal(r6.tripped, true);
  assert.equal(r6.limitKind, 'consecutive');
  assert.equal(r6.consecutiveDenied, 6);
  assert.equal(r6.totalDenied, 6);
  assert.equal(r6.writeDenied, 1);
  assert.equal(r6.safeTool, 'item/fileChange/requestApproval');
  assert.ok(r6.deniedAt.endsWith('Z'));

  // 触发熔断后调用工具成功复位绝不解除熔断状态
  breaker.resetConsecutiveOnToolSuccess();
  assert.equal(breaker.tripped, true);
  assert.equal(breaker.consecutiveDenied, 6);
  assert.equal(breaker.totalDenied, 6);

  const snap = breaker.snapshot();
  assert.equal(snap.tripped, true);
  assert.equal(snap.consecutiveDenied, 6);
  assert.equal(snap.totalDenied, 6);
  assert.equal(snap.writeDenied, 1);
  assert.equal(snap.lastDeniedTool, 'item/fileChange/requestApproval');
  assert.equal(snap.lastDeniedAt, r6.deniedAt);
});

test('InteractionBreaker 累计上限 15 次永不清零：前 15 次穿插成功工具均不熔断，第 16 次触发累计熔断', () => {
  const breaker = new InteractionBreaker({ now: () => 1_700_000_100_000 });

  for (let round = 0; round < 3; round += 1) {
    for (let i = 1; i <= 5; i += 1) {
      const isWrite = i === 1;
      const res = breaker.recordDenial({
        tool: isWrite ? 'write_file' : 'run_command',
        isWrite,
      });
      assert.equal(res.tripped, false);
      assert.equal(res.consecutiveDenied, i);
      assert.equal(res.totalDenied, round * 5 + i);
    }
    breaker.resetConsecutiveOnToolSuccess();
    assert.equal(breaker.consecutiveDenied, 0);
    assert.equal(breaker.totalDenied, (round + 1) * 5);
    assert.equal(breaker.writeDenied, round + 1);
  }

  const r16 = breaker.recordDenial({ tool: 'run_command', isWrite: false });
  assert.equal(r16.tripped, true);
  assert.equal(r16.limitKind, 'total');
  assert.equal(r16.consecutiveDenied, 1);
  assert.equal(r16.totalDenied, 16);
  assert.equal(r16.writeDenied, 3);
  assert.equal(breaker.hasActivity(), true);
});

test('InteractionBreaker 自定义阈值注入与 0 阈值边界', () => {
  const zeroBreaker = createInteractionBreaker({ maxConsecutive: 0, maxTotal: 5 });
  const r1 = zeroBreaker.recordDenial({ tool: 'write_file', isWrite: true });
  assert.equal(r1.tripped, true);
  assert.equal(r1.limitKind, 'consecutive');
  assert.equal(r1.totalDenied, 1);

  const customBreaker = createInteractionBreaker({ maxConsecutive: 2, maxTotal: 3 });
  assert.equal(customBreaker.recordDenial({ tool: 'a' }).tripped, false);
  assert.equal(customBreaker.recordDenial({ tool: 'b' }).tripped, false);
  customBreaker.resetConsecutiveOnToolSuccess();
  assert.equal(customBreaker.recordDenial({ tool: 'c' }).tripped, false);
  const r4 = customBreaker.recordDenial({ tool: 'd' });
  assert.equal(r4.tripped, true);
  assert.equal(r4.limitKind, 'total');
  assert.equal(r4.totalDenied, 4);
});

test('sanitizeInteractionToolLabel / sanitizeInteractionSummary 与 mergeRunLiveness 安全脱敏白名单', () => {
  assert.equal(sanitizeInteractionToolLabel('  \n\t '), 'unknown');
  assert.equal(sanitizeInteractionToolLabel(null), 'unknown');
  const dirty = 'write_file\r\n--secret=sk-1234567890 ' + 'x'.repeat(120);
  const cleaned = sanitizeInteractionToolLabel(dirty);
  assert.equal(cleaned, 'write_file', '换行/空格后的敏感参数载荷必须被彻底截断丢弃');
  assert.equal(sanitizeInteractionToolLabel('exec\nSECRET_ARGS'), 'exec');
  assert.equal(sanitizeInteractionToolLabel('exec --token=TOP_SECRET'), 'exec');
  assert.equal(sanitizeInteractionToolLabel('curl?api_key=TOP_SECRET'), 'curl');
  assert.equal(sanitizeInteractionToolLabel('--secret=sk-123'), 'unknown');
  assert.equal(sanitizeInteractionToolLabel('ovsr-peer/ask_peer'), 'ovsr-peer/ask_peer');
  assert.equal(
    sanitizeInteractionToolLabel('item/fileChange/requestApproval'),
    'item/fileChange/requestApproval',
  );
  assert.equal(sanitizeInteractionToolLabel('a'.repeat(120)).length, MAX_INTERACTION_TOOL_LABEL_CHARS);

  const summary = sanitizeInteractionSummary({
    consecutiveDenied: 2,
    totalDenied: 4,
    writeDenied: 1,
    lastDeniedTool: 'write_file\nsecret',
    lastDeniedAt: '2026-12-28T00:00:00.000Z',
    tripped: true,
    rawArgs: { password: 'leaked' },
  });
  assert.ok(summary);
  assert.equal(summary.consecutiveDenied, 2);
  assert.equal(summary.totalDenied, 4);
  assert.equal(summary.writeDenied, 1);
  assert.equal(summary.lastDeniedTool, 'write_file');
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  assert.equal('rawArgs' in (summary as unknown as Record<string, unknown>), false);

  const merged = mergeRunLiveness(
    {
      phase: 'streaming',
      lastFrameAt: '2026-12-28T00:00:01.000Z',
      lastProgressAt: '2026-12-28T00:00:01.000Z',
      lastKind: 'agent_message_chunk',
      rawText: 'SECRET_BODY',
    },
    {
      remoteState: 'active',
      lastProbeAt: '2026-12-28T00:01:00.000Z',
      thought: 'SECRET_THOUGHT',
    },
  );
  assert.deepEqual(merged, {
    phase: 'streaming',
    lastFrameAt: '2026-12-28T00:00:01.000Z',
    lastProgressAt: '2026-12-28T00:00:01.000Z',
    lastKind: 'agent_message_chunk',
    remoteState: 'active',
    lastProbeAt: '2026-12-28T00:01:00.000Z',
  });
  assert.equal(JSON.stringify(merged).includes('SECRET_'), false);

  // Wave 1.2：脱敏诊断白名单、有界去重 offeredOptionKinds 与零拒收计数晚到可追溯保留
  const dupKinds = Array.from({ length: MAX_INTERACTION_OPTION_KINDS + 4 }, (_, i) => `kind_${i}`);
  const sanitizedKinds = sanitizeInteractionOptionKinds(['allow_once', 'allow_once', '  ', ...dupKinds]);
  assert.equal(sanitizedKinds.length, MAX_INTERACTION_OPTION_KINDS);
  assert.equal(sanitizedKinds[0], 'allow_once');
  assert.equal(sanitizedKinds[1], 'kind_0');

  assert.equal(
    sanitizeInteractionDiagnostic({ reason: 'not_allowed', tool: 'exec', offeredOptionKinds: [] }),
    undefined,
  );
  const lateOnly = sanitizeInteractionSummary({
    consecutiveDenied: 0,
    totalDenied: 0,
    writeDenied: 0,
    lateAfterEndTurnCount: 1,
    lastDiagnostic: {
      reason: 'late_after_end_turn',
      tool: 'exec\nSECRET_ARGS',
      offeredOptionKinds: ['allow_once', 'allow_once'],
      extraSecret: 'DROP_ME',
    },
  });
  assert.ok(lateOnly);
  assert.equal(lateOnly.totalDenied, 0);
  assert.equal(lateOnly.writeDenied, 0);
  assert.equal(lateOnly.tripped, undefined);
  assert.equal(lateOnly.lateAfterEndTurnCount, 1);
  assert.equal(lateOnly.lastDiagnostic?.reason, 'late_after_end_turn');
  assert.equal(lateOnly.lastDiagnostic?.tool, 'exec');
  assert.deepEqual(lateOnly.lastDiagnostic?.offeredOptionKinds, ['allow_once']);
  assert.equal(JSON.stringify(lateOnly).includes('DROP_ME'), false);
  assert.equal(JSON.stringify(lateOnly).includes('SECRET'), false);
});
