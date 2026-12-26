// tests/integration/query-conversation-attribution.test.ts — Layer 1 查询会话归属、写锁追溯、盲审隔离与 compact 6144B 预算回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { IpcClient } from '@ovsr/platform/ipc';
import {
  COMPACT_LIST_BYTE_BUDGET,
  openStore,
  type CompactCaseListItem,
  type CompactRunListItem,
  type FullRunListItem,
} from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  const key = `git:${norm.toLowerCase()}`;
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: key,
    repoKey: `${key}/.git`,
    cwdRel: '.',
    gitState: 'git',
  };
}

async function callMcpTool(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<{
  isError?: boolean;
  structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
}> {
  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    },
  });
  assert.ok(resp?.result, `工具 ${name} 期望返回 result，实际为 ${JSON.stringify(resp)}`);
  return resp.result as {
    isError?: boolean;
    structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

test('Layer 1 端到端：BUSY 写锁归属追溯、幂等重放保首次归属、Sidecar 直连写校验与 status/detail 零漂移', async () => {
  const dir = makeTempDir('ovsr-l1-attr-e2e-');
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

  const fakeDriver = createFakeDriver({ id: 'agy-acp', defaultScript: { autoSettle: false } });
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

    // 1. 会话 A 创建活跃写 Case（经 _meta 注入 conv-owner-A）
    const startA = await callMcpTool(
      mcp,
      1,
      'overseer_dispatch',
      {
        requestId: 'req-l1-a1',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'owner A holds write lock',
        projectPath: repoDir,
      },
      { 'antigravity.google/root_conversation_id': '  conv-owner-A  ' },
    );
    assert.equal(startA.structuredContent.ok, true);
    const dataA = startA.structuredContent.data as { caseId: string; runId: string };

    // 1b. 同 requestId 更换合法 conversationId 幂等重放 -> 必须保留首次创建归属 conv-owner-A
    const replayA = await callMcpTool(
      mcp,
      2,
      'overseer_dispatch',
      {
        requestId: 'req-l1-a1',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'owner A holds write lock',
        projectPath: repoDir,
        conversationId: 'conv-other-replay',
      },
      { 'antigravity.google/conversation_id': 'conv-other-meta' },
    );
    assert.equal(replayA.structuredContent.ok, true);
    assert.equal((replayA.structuredContent.data as { caseId: string }).caseId, dataA.caseId);

    // 2. 会话 B 写同仓撞 BUSY -> 经 conflictingCaseIds 追溯到 conv-owner-A
    const busyB = await callMcpTool(
      mcp,
      3,
      'overseer_dispatch',
      {
        requestId: 'req-l1-b1',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'peer B hits write lock',
        projectPath: repoDir,
      },
      { 'antigravity.google/conversation_id': 'conv-peer-B' },
    );
    assert.equal(busyB.isError, true);
    assert.equal(busyB.structuredContent.error?.['code'], 'BUSY');
    const conflictingCaseIds = busyB.structuredContent.error?.['conflictingCaseIds'] as string[];
    assert.deepEqual(conflictingCaseIds, [dataA.caseId]);

    const csA = await callMcpTool(mcp, 4, 'overseer_query', {
      view: 'case_status',
      caseId: conflictingCaseIds[0]!,
    });
    assert.equal(csA.structuredContent.ok, true);
    assert.equal((csA.structuredContent.data as Record<string, unknown>)['conversationId'], 'conv-owner-A');

    // 3. 无上下文老库风格 Case（conversationId=null）与显式 input.conversationId 覆盖
    const startNoConv = await callMcpTool(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-l1-no-conv',
      adapter: 'agy-acp',
      purpose: 'research',
      brief: 'read without conversation context',
      projectPath: repoDir,
    });
    assert.equal(startNoConv.structuredContent.ok, true);
    const noConvData = startNoConv.structuredContent.data as { caseId: string; runId: string };

    const startExplicitOverride = await callMcpTool(
      mcp,
      6,
      'overseer_case',
      {
        action: 'start',
        template: 'consult',
        requestId: 'req-l1-override',
        brief: 'explicit conversationId overrides actor',
        projectPath: repoDir,
        conversationId: '  conv-explicit-X  ',
        members: [
          { id: 'm1', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp', purpose: 'research' },
        ],
      },
      { 'antigravity.google/conversation_id': 'conv-actor-ignored' },
    );
    assert.equal(startExplicitOverride.structuredContent.ok, true);
    const overrideData = startExplicitOverride.structuredContent.data as {
      caseId: string;
      runIds: string[];
    };

    // 4. 校验 case_list(compact/full) 与 list(compact/full) 均返回正确归属
    for (const detail of ['compact', 'full'] as const) {
      const clRes = await callMcpTool(mcp, detail === 'compact' ? 7 : 8, 'overseer_query', {
        view: 'case_list',
        projectPath: repoDir,
        detail,
      });
      const cases = (clRes.structuredContent.data as { cases: Array<Record<string, unknown>> }).cases;
      const byCaseId = new Map(cases.map((c) => [c['caseId'], c['conversationId']]));
      assert.equal(byCaseId.get(dataA.caseId), 'conv-owner-A');
      assert.equal(byCaseId.get(noConvData.caseId), null);
      assert.equal(byCaseId.get(overrideData.caseId), 'conv-explicit-X');

      const lrRes = await callMcpTool(mcp, detail === 'compact' ? 9 : 10, 'overseer_query', {
        view: 'list',
        projectPath: repoDir,
        detail,
      });
      const runs = (lrRes.structuredContent.data as { runs: Array<Record<string, unknown>> }).runs;
      const byRunCaseId = new Map(runs.map((r) => [r['caseId'], r['conversationId']]));
      assert.equal(byRunCaseId.get(dataA.caseId), 'conv-owner-A');
      assert.equal(byRunCaseId.get(noConvData.caseId), null);
      assert.equal(byRunCaseId.get(overrideData.caseId), 'conv-explicit-X');
    }

    // 5. 共享 Run 视图零漂移：status / detail / case_detail.runs 不得新增 conversationId；case_detail 顶层保持一致
    const statusRes = await callMcpTool(mcp, 11, 'overseer_query', { view: 'status', runId: dataA.runId });
    const detailRes = await callMcpTool(mcp, 12, 'overseer_query', { view: 'detail', runId: dataA.runId });
    const caseDetailRes = await callMcpTool(mcp, 13, 'overseer_query', {
      view: 'case_detail',
      caseId: dataA.caseId,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(statusRes.structuredContent.data as object, 'conversationId'),
      false,
      'query(status) 不得漂移新增 conversationId',
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(detailRes.structuredContent.data as object, 'conversationId'),
      false,
      'query(detail) 不得漂移新增 conversationId',
    );
    const cdData = caseDetailRes.structuredContent.data as {
      conversationId: string | null;
      runs: Array<Record<string, unknown>>;
    };
    assert.equal(cdData.conversationId, 'conv-owner-A');
    assert.equal(
      Object.prototype.hasOwnProperty.call(cdData.runs[0]!, 'conversationId'),
      false,
      'case_detail.runs 不得漂移新增 conversationId',
    );

    // 6. Sidecar 直连 HTTP /v1/call 写路径（绕过 MCP：单发 dispatch + 多成员 case start）同样强制拦截非法 conversationId，且容错空白 actor
    const directClient = new IpcClient({
      host: sidecar.runtime.host,
      port: sidecar.runtime.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
    });
    const badDirectSingle = await directClient.request<{
      ok: boolean;
      error?: { code?: string; reason?: string };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-direct-single-bad',
          adapter: 'agy-acp',
          purpose: 'research',
          brief: 'direct bad single',
          projectPath: repoDir,
          conversationId: 'x'.repeat(257),
        },
        actor: { conversationId: 'conv-actor-ok' },
      },
    });
    assert.equal(badDirectSingle.body.ok, false);
    assert.equal(badDirectSingle.body.error?.code, ERROR_CODES.INVALID_INPUT);
    assert.equal(badDirectSingle.body.error?.reason, 'invalid_conversation_id');

    const blankActorDirectResp = await directClient.request<{
      ok: boolean;
      data?: { caseId: string; runId: string };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-direct-single-blank-actor',
          adapter: 'agy-acp',
          purpose: 'research',
          brief: 'direct blank actor fallback',
          projectPath: repoDir,
        },
        actor: { conversationId: '   ' },
      },
    });
    assert.equal(blankActorDirectResp.body.ok, true);
    const blankActorDirect = blankActorDirectResp.body.data!;
    assert.equal(sidecar.store!.queryCaseStatusView(blankActorDirect.caseId)?.conversationId, null);

    const badDirectMulti = await directClient.request<{
      ok: boolean;
      error?: { code?: string; reason?: string };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'case',
        input: {
          action: 'start',
          template: 'consult',
          requestId: 'req-direct-multi-bad',
          brief: 'bad direct multi',
          projectPath: repoDir,
          conversationId: 'bad\nconv',
          members: [
            { id: 'm1', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp', purpose: 'research' },
          ],
        },
        actor: { conversationId: 'conv-actor-ok' },
      },
    });
    assert.equal(badDirectMulti.body.ok, false);
    assert.equal(badDirectMulti.body.error?.code, ERROR_CODES.INVALID_INPUT);
    assert.equal(badDirectMulti.body.error?.reason, 'invalid_conversation_id');

    // 清理全部活跃假运行
    const activeRunIds = [dataA.runId, noConvData.runId, ...overrideData.runIds, blankActorDirect.runId];
    await waitUntil(() => activeRunIds.every((rid) => Boolean(fakeDriver.getController(rid))));
    for (const runId of activeRunIds) {
      fakeDriver.getController(runId)?.settle({ status: 'completed', reason: 'end_turn', reportText: 'done' });
    }
    await waitUntil(() => sidecar.engine!.getRuntimeCounts().activeHandles === 0);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Layer 1 盲审与历史失败盲卷：case_status/case_list/list 归属可见且敏感投影继续零泄漏', async () => {
  const dir = makeTempDir('ovsr-l1-blind-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  try {
    const ws = makeWs(dir);
    const reportPath = path.join(dir, 'secret-blind-report.md');
    fs.writeFileSync(reportPath, '机密盲审正文：绝不可泄漏', 'utf8');

    // A. 未公开在途盲审 consult（independentReview=true）
    const activeBlind = store.startMultiMemberCase({
      requestId: 'req-blind-active',
      instanceId: 'sc-1',
      projectId: 'proj-blind',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      conversationId: 'conv-blind-active',
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        title: '未公开盲审',
        brief: '盲审任务',
        independentReview: true,
        members: [
          { id: 'r1', role: 'reviewer', access: 'read', workerId: 'codex-gpt', adapter: 'codex-gpt', purpose: 'review' },
          { id: 'r2', role: 'reviewer', access: 'read', workerId: 'codex-gpt', adapter: 'codex-gpt', purpose: 'review' },
        ],
      },
    });
    const runBlindA1 = activeBlind.runIds[0]!;
    store.markBeforeSend({
      runId: runBlindA1,
      instanceId: 'sc-1',
      binding: { threadId: 'thr-secret-blind-1', sessionMode: 'persistent' },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: runBlindA1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath, reportPreview: '敏感盲审预览' },
      reply: {
        refPostId: activeBlind.solicitPostId!,
        payload: { summary: '敏感盲审摘要', reportPath },
      },
    });

    // B. 历史失败盲卷（r1 完成答卷、r2 失败退出 -> blockingBlind.state='failed_incomplete' 且 blindReviewPending=true）
    const failedBlind = store.startMultiMemberCase({
      requestId: 'req-blind-failed',
      instanceId: 'sc-1',
      projectId: 'proj-blind',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      conversationId: 'conv-blind-failed',
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        title: '历史失败盲卷',
        brief: '失败盲审任务',
        independentReview: true,
        members: [
          { id: 'r1', role: 'reviewer', access: 'read', workerId: 'codex-gpt', adapter: 'codex-gpt', purpose: 'review' },
          { id: 'r2', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp', purpose: 'review' },
        ],
      },
    });
    const runBlindF1 = failedBlind.runIds[0]!;
    const runBlindF2 = failedBlind.runIds[1]!;
    store.markBeforeSend({
      runId: runBlindF1,
      instanceId: 'sc-1',
      binding: { threadId: 'thr-secret-blind-f1', sessionMode: 'persistent' },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: runBlindF1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath, reportPreview: '历史失败卷敏感预览' },
      reply: {
        refPostId: failedBlind.solicitPostId!,
        payload: { summary: '历史失败卷摘要', reportPath },
      },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: runBlindF2,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'driver_crash',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'partial_failure',
            anchor: { stage: 'consult', solicitPostId: failedBlind.solicitPostId! },
          }),
        },
      }),
    });

    // 校验 case_status / case_list / list(compact & full)：归属可见、敏感投影继续封存
    const activeStatus = store.queryCaseStatusView(activeBlind.caseId)!;
    assert.equal(activeStatus.conversationId, 'conv-blind-active');
    assert.equal(activeStatus.blindReviewPending, true);

    const failedStatus = store.queryCaseStatusView(failedBlind.caseId)!;
    assert.equal(failedStatus.conversationId, 'conv-blind-failed');
    assert.equal(failedStatus.blindReviewPending, true);
    assert.equal(failedStatus.blockingBlind.state, 'failed_incomplete');

    const compactCasesPayload = store.queryCaseListView({ projectId: 'proj-blind', detail: 'compact' });
    const fullCasesPayload = store.queryCaseListView({ projectId: 'proj-blind', detail: 'full' });
    for (const cases of [
      compactCasesPayload.cases as readonly CompactCaseListItem[],
      fullCasesPayload.cases,
    ]) {
      assert.equal(cases.find((c) => c.caseId === activeBlind.caseId)?.conversationId, 'conv-blind-active');
      assert.equal(cases.find((c) => c.caseId === failedBlind.caseId)?.conversationId, 'conv-blind-failed');
    }

    const compactRunsPayload = store.queryListRunsView({ projectId: 'proj-blind', detail: 'compact' });
    const compactRuns = compactRunsPayload.runs as readonly CompactRunListItem[];
    for (const [rid, conv] of [
      [runBlindA1, 'conv-blind-active'],
      [runBlindF1, 'conv-blind-failed'],
    ] as const) {
      const item = compactRuns.find((r) => r.runId === rid)!;
      assert.equal(item.conversationId, conv);
      assert.equal(item.hidden, true);
      assert.equal(item.preview, null);
    }

    const fullRunsPayload = store.queryListRunsView({ projectId: 'proj-blind', detail: 'full' });
    const fullRuns = fullRunsPayload.runs as readonly FullRunListItem[];
    for (const [rid, conv] of [
      [runBlindA1, 'conv-blind-active'],
      [runBlindF1, 'conv-blind-failed'],
    ] as const) {
      const item = fullRuns.find((r) => r.runId === rid)!;
      assert.equal(item.conversationId, conv);
      assert.equal(item.hidden, true);
      assert.equal(item.threadId, undefined);
      assert.equal(item.preview, null);
    }

    // 序列化全量载荷不得泄漏任何预置敏感标记或隐藏 threadId
    const sensitiveTokens = [
      '机密盲审正文',
      '敏感盲审预览',
      '敏感盲审摘要',
      '历史失败卷敏感预览',
      '历史失败卷摘要',
      'thr-secret-blind-1',
      'thr-secret-blind-f1',
    ];
    for (const payload of [compactCasesPayload, fullCasesPayload, compactRunsPayload, fullRunsPayload]) {
      const serialized = JSON.stringify(payload);
      for (const token of sensitiveTokens) {
        assert.equal(serialized.includes(token), false, `盲审列表投影不得泄漏敏感标记 ${token}`);
      }
    }

    // threadId 筛选继续排除在途与历史失败隐藏盲审 Run（防侧信道）
    assert.equal(store.queryListRunsView({ threadId: 'thr-secret-blind-1', detail: 'full' }).runs.length, 0);
    assert.equal(store.queryListRunsView({ threadId: 'thr-secret-blind-f1', detail: 'full' }).runs.length, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Layer 1 compact 6144B 分页契约：多字节等时间戳缩页、合法超长 stopping Run 与首/中/末位 7000B 历史脏值不截断', async () => {
  const dir = makeTempDir('ovsr-l1-compact-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  try {
    const ws = makeWs(dir);
    // 1. 多字节 256 汉字合法 conversationId + 等时间戳多页缩页（<= 6144B，精确数量/去重/顺序/末页 null）
    const cjkConv = '会'.repeat(256); // 256 chars, 768 UTF-8 bytes
    const sharedTs = '2026-12-26T04:00:00.000Z';
    const createdCjkCaseIds: string[] = [];

    for (let i = 0; i < 12; i += 1) {
      const c = store.startMultiMemberCase({
        requestId: `req-cjk-${i}`,
        instanceId: 'sc-1',
        projectId: 'proj-cjk',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: ws,
        conversationId: cjkConv,
        now: sharedTs,
        planInput: {
          template: 'single',
          protocolVersion: PROTOCOL_VERSION,
          title: `标题-${i}-${'长'.repeat(60)}`,
          brief: 'compact multibyte pagination',
          members: [{ id: 'm1', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'research' }],
        },
      });
      createdCjkCaseIds.push(c.caseId);
    }
    const expectedCaseOrder = [...createdCjkCaseIds].sort();

    const seenCases: string[] = [];
    let caseCursor: string | undefined;
    let casePages = 0;
    do {
      const page = store.queryCaseListView({
        projectId: 'proj-cjk',
        detail: 'compact',
        limit: 12,
        cursor: caseCursor,
      });
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      assert.ok(bytes <= COMPACT_LIST_BYTE_BUDGET, `等时间戳多字节分页字节 ${bytes} 超过 6144B`);
      for (const item of page.cases as readonly CompactCaseListItem[]) {
        assert.equal(item.conversationId, cjkConv, '合法 256 汉字 conversationId 严禁截断');
        seenCases.push(item.caseId);
      }
      caseCursor = page.nextCursor ?? undefined;
      casePages += 1;
    } while (caseCursor && casePages < 20);

    assert.ok(casePages >= 2, '多字节 12 条应触发 6144B 分页拆页');
    assert.equal(caseCursor, undefined, '末页 nextCursor 必须为 null');
    assert.equal(seenCases.length, 12);
    assert.equal(new Set(seenCases).size, 12);
    assert.deepEqual(seenCases, expectedCaseOrder, '同时间戳分页必须严格按 id ASC 保持顺序且无跳项');

    // 2. 合法新记录单条不可裁字段超 6144B（长 stopping reason 5200B + 256 汉字合法 conversationId）：确定性中位逐页推进
    const longStopReason = 'S'.repeat(5200);
    const overBudgetRunId = 'run-stop-1';
    for (let i = 0; i < 3; i += 1) {
      const rid = `run-stop-${i}`;
      store.startMultiMemberCase({
        requestId: `req-stop-${i}`,
        instanceId: 'sc-1',
        caseId: `case-stop-${i}`,
        runIdsByMember: { m1: rid },
        projectId: 'proj-stop-over',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: ws,
        conversationId: cjkConv,
        now: sharedTs,
        planInput: {
          template: 'single',
          protocolVersion: PROTOCOL_VERSION,
          title: `stop-${i}`,
          brief: 'new legal over-budget stopping run',
          members: [{ id: 'm1', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'research' }],
        },
      });
      if (i === 1) {
        store.markStopping({ runId: rid, instanceId: 'sc-1', reason: longStopReason });
      }
    }
    rawDb
      .prepare(`UPDATE runs SET updated_at = ? WHERE case_id IN (SELECT id FROM cases WHERE project_id = 'proj-stop-over')`)
      .run(sharedTs);

    const stopPageIds: string[][] = [];
    const seenStopRuns: CompactRunListItem[] = [];
    let stopCursor: string | undefined;
    do {
      const page = store.queryListRunsView({
        projectId: 'proj-stop-over',
        detail: 'compact',
        limit: 12,
        cursor: stopCursor,
      });
      const runs = page.runs as readonly CompactRunListItem[];
      stopPageIds.push(runs.map((r) => r.runId));
      seenStopRuns.push(...runs);
      if (runs.some((r) => r.runId === overBudgetRunId)) {
        assert.equal(runs.length, 1, '超预算 stopping Run 必须独占单页，不得与普通项混为一页');
      } else {
        assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= COMPACT_LIST_BYTE_BUDGET);
      }
      stopCursor = page.nextCursor ?? undefined;
    } while (stopCursor && stopPageIds.length < 10);

    assert.equal(stopCursor, undefined);
    assert.deepEqual(stopPageIds, [['run-stop-0'], ['run-stop-1'], ['run-stop-2']]);
    const overItem = seenStopRuns[1]!;
    assert.equal(overItem.conversationId, cjkConv, '单条不可裁字段超预算时必须完整保留 conversationId');
    assert.equal(overItem.reason, longStopReason);

    // 3. 历史脏库 7000B conversation_id 确定性覆盖 Case 与 Run 首/中/末位（等时间戳）：逐页断言不混页、不截断、游标不跳项
    const legacy7k = 'L'.repeat(7000);
    const expectedSliceByPos = {
      first: [[0], [1, 2]],
      middle: [[0], [1], [2]],
      last: [[0, 1], [2]],
    } as const;
    for (const position of ['first', 'middle', 'last'] as const) {
      const pid = `proj-legacy-${position}`;
      const targetIdx = position === 'first' ? 0 : position === 'middle' ? 1 : 2;
      const caseIds = [0, 1, 2].map((i) => `case-legacy-${position}-${i}`);
      const runIds = [0, 1, 2].map((i) => `run-legacy-${position}-${i}`);
      for (let i = 0; i < 3; i += 1) {
        store.startMultiMemberCase({
          requestId: `req-${position}-${i}`,
          instanceId: 'sc-1',
          caseId: caseIds[i]!,
          runIdsByMember: { m1: runIds[i]! },
          projectId: pid,
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          conversationId: `conv-short-${i}`,
          now: sharedTs,
          planInput: {
            template: 'single',
            protocolVersion: PROTOCOL_VERSION,
            title: `legacy-${position}-${i}`,
            brief: 'legacy dirty db test',
            members: [{ id: 'm1', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'research' }],
          },
        });
      }
      const targetCaseId = caseIds[targetIdx]!;
      rawDb.prepare(`UPDATE cases SET conversation_id = ?, updated_at = ? WHERE id = ?`).run(
        legacy7k,
        sharedTs,
        targetCaseId,
      );
      rawDb
        .prepare(`UPDATE runs SET updated_at = ? WHERE case_id IN (SELECT id FROM cases WHERE project_id = ?)`)
        .run(sharedTs, pid);

      // case_list 逐页断言
      const casePagesGot: string[][] = [];
      const gotCases: CompactCaseListItem[] = [];
      let curC: string | undefined;
      do {
        const page = store.queryCaseListView({ projectId: pid, detail: 'compact', limit: 12, cursor: curC });
        const items = page.cases as readonly CompactCaseListItem[];
        casePagesGot.push(items.map((c) => c.caseId));
        gotCases.push(...items);
        if (items.some((c) => c.caseId === targetCaseId)) {
          assert.equal(items.length, 1, `legacy-${position} case_list 超预算页必须仅含 1 项`);
        } else {
          assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= COMPACT_LIST_BYTE_BUDGET);
        }
        curC = page.nextCursor ?? undefined;
      } while (curC && casePagesGot.length < 10);
      assert.equal(curC, undefined, `legacy-${position} case_list 末页游标须为 null`);
      assert.deepEqual(
        casePagesGot,
        expectedSliceByPos[position].map((g) => g.map((idx) => caseIds[idx]!)),
      );
      assert.equal(gotCases[targetIdx]!.conversationId, legacy7k, `legacy-${position} case 归属严禁截断`);

      // list 逐页断言（runIds 与 caseIds 同为确定性首/中/末位）
      const targetRunId = runIds[targetIdx]!;
      const runPagesGot: string[][] = [];
      const gotRuns: CompactRunListItem[] = [];
      let curR: string | undefined;
      do {
        const page = store.queryListRunsView({ projectId: pid, detail: 'compact', limit: 12, cursor: curR });
        const items = page.runs as readonly CompactRunListItem[];
        runPagesGot.push(items.map((r) => r.runId));
        gotRuns.push(...items);
        if (items.some((r) => r.runId === targetRunId)) {
          assert.equal(items.length, 1, `legacy-${position} list 超预算页必须仅含 1 项`);
        } else {
          assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= COMPACT_LIST_BYTE_BUDGET);
        }
        curR = page.nextCursor ?? undefined;
      } while (curR && runPagesGot.length < 10);
      assert.equal(curR, undefined, `legacy-${position} list 末页游标须为 null`);
      assert.deepEqual(
        runPagesGot,
        expectedSliceByPos[position].map((g) => g.map((idx) => runIds[idx]!)),
      );
      assert.equal(gotRuns[targetIdx]!.conversationId, legacy7k, `legacy-${position} run 归属严禁截断`);
    }

    // 历史超长 conversationId 仍可通过 query(case_list / list) 精确筛选命中
    const filteredCases = store.queryCaseListView({ conversationId: legacy7k, detail: 'full' });
    assert.equal(filteredCases.cases.length, 3);
    const filteredRuns = store.queryListRunsView({ conversationId: legacy7k, detail: 'full' });
    assert.equal(filteredRuns.runs.length, 3);
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
