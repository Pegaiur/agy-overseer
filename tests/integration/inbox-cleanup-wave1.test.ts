// tests/integration/inbox-cleanup-wave1.test.ts — Wave 1 端到端集成测试（BUSY 4 态分类、14 字段 MCP 投影与 session-keys 盲审去侧信道）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

const ALLOWED_14_ERROR_KEYS: ReadonlySet<string> = new Set([
  'code',
  'message',
  'next',
  'requestId',
  'reason',
  'projectId',
  'checkoutRoot',
  'accepted',
  'candidates',
  'conflictingRunIds',
  'conflictingCaseIds',
  'alternatives',
  'suggestedActions',
  'unresolvedRunIds',
]);

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function callMcpTool(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError?: boolean;
  structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
}> {
  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(resp?.result, `工具 ${name} 期望返回 result，实际为 ${JSON.stringify(resp)}`);
  return resp.result as {
    isError?: boolean;
    structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
  };
}

function assertClosed14ErrorKeys(errObj: Record<string, unknown> | undefined): Record<string, unknown> {
  assert.ok(errObj, '期望返回结构化错误对象');
  const illegal = Object.keys(errObj).filter((k) => !ALLOWED_14_ERROR_KEYS.has(k));
  assert.deepEqual(illegal, [], `发现 14 字段封闭白名单外的越界键：${illegal.join(', ')}`);
  return errObj;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

test('Wave 1 端到端：BUSY 4 态写锁诊断、同案空闲归属复用与 14 字段封闭错误投影', async () => {
  const dir = makeTempDir('ovsr-wave1-int-lock-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const fakeDriver = createFakeDriver({ id: 'fake', defaultScript: { autoSettle: false } });
  const registry = new DriverRegistry().registerAdapter(fakeDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });

    // 1. Case A 启动活跃写运行
    const startA = await callMcpTool(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-w1-a1',
      adapter: 'fake',
      purpose: 'implement',
      brief: 'case A active write',
      projectPath: repoDir,
    });
    assert.equal(startA.structuredContent.ok, true);
    const dataA = startA.structuredContent.data as { caseId: string; runId: string };

    // 1b. 异案 Case B 并发写 -> 态 1（活跃写）：next='wait'，透传 conflictingRunIds + conflictingCaseIds，无 unresolvedRunIds / suggestedActions
    const busyActive = await callMcpTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-w1-b-active',
      adapter: 'fake',
      purpose: 'implement',
      brief: 'case B blocked by active write',
      projectPath: repoDir,
    });
    assert.equal(busyActive.isError, true);
    const activeErr = assertClosed14ErrorKeys(busyActive.structuredContent.error);
    assert.equal(activeErr['code'], ERROR_CODES.BUSY);
    assert.equal(activeErr['reason'], 'workspace_busy');
    assert.equal(activeErr['next'], 'wait');
    assert.equal(activeErr['checkoutRoot'], repoDir.replaceAll('\\', '/'));
    assert.deepEqual(activeErr['conflictingRunIds'], [dataA.runId]);
    assert.deepEqual(activeErr['conflictingCaseIds'], [dataA.caseId]);
    assert.equal('unresolvedRunIds' in activeErr, false);
    assert.equal('suggestedActions' in activeErr, false);

    // 2. 让 Case A 写运行 failed -> 落 waiting，释放 writer_run_id 但保留 owner_case_id
    fakeDriver.getController(dataA.runId)?.fail('need_ruling');
    await waitUntil(() => sidecar.store?.queryCaseStatus(dataA.caseId)?.state === 'waiting');

    // 2b. 异案 Case B 写派发 -> 态 4（等待归属）：next='query_status'，仅 conflictingCaseIds，省略 conflictingRunIds，文案标注等待归属（Case 状态：waiting）
    const busyOwner = await callMcpTool(mcp, 3, 'overseer_dispatch', {
      requestId: 'req-w1-b-owner',
      adapter: 'fake',
      purpose: 'implement',
      brief: 'case B blocked by owner hold',
      projectPath: repoDir,
    });
    assert.equal(busyOwner.isError, true);
    const ownerErr = assertClosed14ErrorKeys(busyOwner.structuredContent.error);
    assert.equal(ownerErr['code'], ERROR_CODES.BUSY);
    assert.equal(ownerErr['reason'], 'workspace_busy');
    assert.equal(ownerErr['next'], 'query_status');
    assert.deepEqual(ownerErr['conflictingCaseIds'], [dataA.caseId]);
    assert.equal('conflictingRunIds' in ownerErr, false);
    assert.equal('unresolvedRunIds' in ownerErr, false);
    assert.equal('suggestedActions' in ownerErr, false);
    assert.ok(String(ownerErr['message']).includes('等待归属（Case 状态：waiting）'));

    // 2c. 同案 Case A 自身 resume 复用空闲归属工作区 -> 成功放行
    const caseAStatus = sidecar.store!.queryCaseStatus(dataA.caseId)!;
    const resumeA = await callMcpTool(mcp, 4, 'overseer_case', {
      action: 'resume',
      requestId: 'req-w1-a-resume',
      caseId: dataA.caseId,
      expectedRevision: caseAStatus.revision,
      extraRuns: 1,
      next: 'continue',
    });
    assert.equal(resumeA.structuredContent.ok, true);
    const resumeData = resumeA.structuredContent.data as { runIds: string[] };
    const resumedRunId = resumeData.runIds[0]!;

    // 3. 将 Case A 新 Run 置为未释放 unknown（通过 SQLite 模拟崩溃遗留未停稳态）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(`UPDATE runs SET status = 'unknown', released_at = NULL WHERE id = ?`)
        .run(resumedRunId);
      rawDb
        .prepare(`UPDATE cases SET state = 'waiting', reason = 'run_unknown' WHERE id = ?`)
        .run(dataA.caseId);

      // 3b. 异案 Case B 写派发 -> 态 2（未释放 unknown）：next='release'，同时透传 conflictingRunIds、unresolvedRunIds 与 conflictingCaseIds
      const busyUnk = await callMcpTool(mcp, 5, 'overseer_dispatch', {
        requestId: 'req-w1-b-unknown',
        adapter: 'fake',
        purpose: 'implement',
        brief: 'case B blocked by unresolved unknown',
        projectPath: repoDir,
      });
      assert.equal(busyUnk.isError, true);
      const unkErr = assertClosed14ErrorKeys(busyUnk.structuredContent.error);
      assert.equal(unkErr['code'], ERROR_CODES.BUSY);
      assert.equal(unkErr['next'], 'release');
      assert.deepEqual(unkErr['conflictingRunIds'], [resumedRunId]);
      assert.deepEqual(unkErr['unresolvedRunIds'], [resumedRunId]);
      assert.deepEqual(unkErr['conflictingCaseIds'], [dataA.caseId]);

      // 4. 模拟遗留写锁占位（writer_run_id 指向已终态 completed run）-> 态 3：next='query_status'，绝不入 unresolvedRunIds
      rawDb
        .prepare(`UPDATE runs SET status = 'completed', released_at = '2026-04-01T00:00:00.000Z' WHERE id = ?`)
        .run(resumedRunId);

      const busyLegacy = await callMcpTool(mcp, 6, 'overseer_dispatch', {
        requestId: 'req-w1-b-legacy',
        adapter: 'fake',
        purpose: 'implement',
        brief: 'case B blocked by legacy writer lock',
        projectPath: repoDir,
      });
      assert.equal(busyLegacy.isError, true);
      const legErr = assertClosed14ErrorKeys(busyLegacy.structuredContent.error);
      assert.equal(legErr['code'], ERROR_CODES.BUSY);
      assert.equal(legErr['next'], 'query_status');
      assert.deepEqual(legErr['conflictingRunIds'], [resumedRunId]);
      assert.deepEqual(legErr['conflictingCaseIds'], [dataA.caseId]);
      assert.equal('unresolvedRunIds' in legErr, false);
      assert.ok(String(legErr['message']).includes('遗留写锁占位（run 状态：completed）'));
    } finally {
      rawDb.close();
    }
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Wave 1 端到端：session-keys.ts 盲审去侧信道（consult 独立盲审 / salon_blind 屏蔽）与 publish 后恢复公开透传', async () => {
  const dir = makeTempDir('ovsr-wave1-int-blind-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const codexFake = createFakeDriver({
    id: 'codex-gpt',
    defaultScript: { autoSettle: false },
  });
  const registry = new DriverRegistry().registerAdapter(codexFake);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });

    // 1. 启动 consult 独立盲审（成员名册绑定敏感 sessionKey），未广播前跨案撞键必须阻断且零侧信道
    const blindConsultRes = await callMcpTool(mcp, 1, 'overseer_case', {
      action: 'start',
      requestId: 'req-blind-consult-e2e',
      template: 'consult',
      brief: 'independent blind review',
      independentReview: true,
      projectPath: repoDir,
      members: [
        {
          id: 'r1',
          role: 'advisor',
          profile: 'codex-gpt',
          adapter: 'codex-gpt',
          sessionKey: 'codex-thread:thr_blind_c_01',
        },
        {
          id: 'r2',
          role: 'advisor',
          profile: 'codex-gpt',
          adapter: 'codex-gpt',
          sessionKey: 'codex-thread:thr_blind_c_02',
        },
      ],
    });
    assert.equal(blindConsultRes.structuredContent.ok, true);
    const blindConsultData = blindConsultRes.structuredContent.data as {
      caseId: string;
      runIds: string[];
    };

    const probeBlindConsult = await callMcpTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-probe-blind-consult',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'probe blind consult key',
      projectPath: repoDir,
      sessionKey: 'codex-thread:thr_blind_c_01',
    });
    assert.equal(probeBlindConsult.isError, true);
    const blindConsultErr = assertClosed14ErrorKeys(probeBlindConsult.structuredContent.error);
    assert.equal(blindConsultErr['code'], ERROR_CODES.BUSY);
    assert.equal(blindConsultErr['reason'], 'session_busy');
    assert.equal('conflictingCaseIds' in blindConsultErr, false, '未公开盲审严禁暴露 conflictingCaseIds');
    assert.equal('conflictingRunIds' in blindConsultErr, false, '未公开盲审严禁暴露 conflictingRunIds');
    assert.equal(
      String(blindConsultErr['message']).includes('thr_blind_c_01'),
      false,
      '未公开盲审严禁回显敏感线程键',
    );

    // 2. 启动 salon_blind（活跃盲审 Run 直接持键），跨案撞键同样抑制 conflictingRunIds/conflictingCaseIds 与敏感键
    const blindSalonRes = await callMcpTool(mcp, 3, 'overseer_case', {
      action: 'start',
      requestId: 'req-blind-salon-e2e',
      template: 'salon',
      brief: 'blind salon parallel',
      startMode: 'blind_parallel',
      projectPath: repoDir,
      members: [
        {
          id: 's1',
          role: 'peer',
          profile: 'codex-gpt',
          adapter: 'codex-gpt',
          sessionKey: 'codex-thread:thr_blind_s_01',
        },
        {
          id: 's2',
          role: 'peer',
          profile: 'codex-gpt',
          adapter: 'codex-gpt',
          sessionKey: 'codex-thread:thr_blind_s_02',
        },
      ],
    });
    assert.equal(blindSalonRes.structuredContent.ok, true);

    const probeBlindSalon = await callMcpTool(mcp, 4, 'overseer_dispatch', {
      requestId: 'req-probe-blind-salon',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'probe blind salon key',
      projectPath: repoDir,
      sessionKey: 'codex-thread:thr_blind_s_01',
    });
    assert.equal(probeBlindSalon.isError, true);
    const blindSalonErr = assertClosed14ErrorKeys(probeBlindSalon.structuredContent.error);
    assert.equal(blindSalonErr['code'], ERROR_CODES.BUSY);
    assert.equal(blindSalonErr['reason'], 'session_busy');
    assert.equal('conflictingCaseIds' in blindSalonErr, false);
    assert.equal('conflictingRunIds' in blindSalonErr, false);
    assert.equal(String(blindSalonErr['message']).includes('thr_blind_s_01'), false);

    // 3. 让 blindConsult 两名成员答卷齐卷，引擎自动广播公开后落 waiting（blindReviewPending=false）
    for (const rid of blindConsultData.runIds) {
      codexFake.getController(rid)?.complete({
        summary: 'done',
        reportText: 'blind answer',
      });
    }
    await waitUntil(() => sidecar.store?.queryCaseStatus(blindConsultData.caseId)?.state === 'waiting');
    assert.equal(sidecar.store!.getBlindVisibilityContext(blindConsultData.caseId).blindReviewPending, false);

    // 广播公开后：再次跨案撞键恢复公开资格，正常透出 conflictingCaseIds
    const probeAfterPub = await callMcpTool(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-probe-after-pub',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'probe published consult key',
      projectPath: repoDir,
      sessionKey: 'codex-thread:thr_blind_c_01',
    });
    assert.equal(probeAfterPub.isError, true);
    const pubErr = assertClosed14ErrorKeys(probeAfterPub.structuredContent.error);
    assert.equal(pubErr['code'], ERROR_CODES.BUSY);
    assert.equal(pubErr['reason'], 'session_busy');
    assert.deepEqual(pubErr['conflictingCaseIds'], [blindConsultData.caseId]);

    // 4. 公开活跃 single Run 跨案冲突（Step 2）经 MCP 同时透出 conflictingRunIds + conflictingCaseIds
    const pubSingle = await callMcpTool(mcp, 6, 'overseer_dispatch', {
      requestId: 'req-pub-single-sess',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'public active session',
      projectPath: repoDir,
      sessionKey: 'codex-thread:thr_pub_open_01',
    });
    assert.equal(pubSingle.structuredContent.ok, true);
    const pubSingleData = pubSingle.structuredContent.data as { caseId: string; runId: string };

    const probePubSingle = await callMcpTool(mcp, 7, 'overseer_dispatch', {
      requestId: 'req-probe-pub-single',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'clash with public session',
      projectPath: repoDir,
      sessionKey: 'codex-thread:thr_pub_open_01',
    });
    assert.equal(probePubSingle.isError, true);
    const pubSingleErr = assertClosed14ErrorKeys(probePubSingle.structuredContent.error);
    assert.equal(pubSingleErr['code'], ERROR_CODES.BUSY);
    assert.equal(pubSingleErr['reason'], 'session_busy');
    assert.deepEqual(pubSingleErr['conflictingRunIds'], [pubSingleData.runId]);
    assert.deepEqual(pubSingleErr['conflictingCaseIds'], [pubSingleData.caseId]);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
