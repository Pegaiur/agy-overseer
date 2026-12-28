// tests/unit/sidecar/wave1-settlement-guard.test.ts — Wave 1 结算守卫单测（B3 getter 现读与 B5 重试现读停止标志）
import assert from 'node:assert/strict';
import test from 'node:test';
import { DriverRegistry } from '@ovsr/drivers';
import { executeSettlementWithGuard } from '../../../packages/sidecar/src/settlement-guard.ts';

test('Wave 1（B4 回归）：DriverRegistry.disposeAll 并发触发所有适配器 dispose，慢 AGY 停稳绝不延迟 Codex 同步置位', async () => {
  const order: string[] = [];
  let releaseAgy!: () => void;
  const agyGate = new Promise<void>((r) => { releaseAgy = r; });

  const reg = new DriverRegistry({ enableProbeCache: false });
  reg.registerAdapter({
    id: 'agy-acp',
    label: 'Slow AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process' },
    async start() { throw new Error('unused'); },
    async dispose() {
      order.push('agy_start');
      await agyGate;
      order.push('agy_done');
    },
  });
  reg.registerAdapter({
    id: 'codex-gpt',
    label: 'Fast Codex',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'external' },
    async start() { throw new Error('unused'); },
    async dispose() {
      order.push('codex_disposed');
    },
  });

  const task = reg.disposeAll();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(order.includes('codex_disposed'), 'Codex dispose 必须在 AGY 停稳前即并发执行');
  assert.ok(!order.includes('agy_done'));
  releaseAgy();
  await task;
  assert.ok(order.includes('agy_done'));
});

test('Wave 1（B3 回归）：DB 持续不可写时从 knownInlineParentRunId getter 现读最新父 Run ID 并立即通知父方', async () => {
  let discoveredParentId: string | null = null;
  const notified: Array<{ childRunId: string; parentRunId: string; status: string; reason: string }> = [];

  const res = await executeSettlementWithGuard<null>({
    runId: 'run-child-b3',
    caseId: 'case-b3',
    segment: 1,
    instanceId: 'sc-b3',
    store: {
      commitSettlementFallback() {
        throw new Error('disk_readonly');
      },
    } as never,
    signals: {} as never,
    enqueueRunOp: async (_runId, op) => op(),
    retryBackoffMs: 0,
    get knownInlineParentRunId() {
      return discoveredParentId;
    },
    onInlineChildFallback: (info) => {
      notified.push(info);
    },
    attempt: () => {
      // 模拟首次 attempt 内部才查到父 Run ID，随后主事务失败
      discoveredParentId = 'run-parent-b3';
      throw new Error('primary_write_failed');
    },
  });

  assert.equal(res.kind, 'unwritable');
  assert.deepEqual(notified, [
    {
      childRunId: 'run-child-b3',
      parentRunId: 'run-parent-b3',
      status: 'unknown',
      reason: 'settlement_failed',
    },
  ]);
});
