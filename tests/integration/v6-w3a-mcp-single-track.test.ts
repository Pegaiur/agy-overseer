// tests/integration/v6-w3a-mcp-single-track.test.ts — Wave 3A 公开 10 MCP 工具 V6 单轨端到端集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ERROR_CODES, QUERY_VIEWS } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES, buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import { createRuntimeLayout } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil timed out');
}

interface McpRawResp {
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: {
      readonly ok: boolean;
      readonly data?: Record<string, unknown>;
      readonly error?: Record<string, unknown>;
    };
  };
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

async function callRaw(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpRawResp> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return (resp ?? {}) as unknown as McpRawResp;
}

async function callOk<T = Record<string, unknown>>(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const resp = await callRaw(mcp, id, name, args);
  assert.equal(resp.error, undefined, `${name} 不应返回 JSON-RPC error: ${JSON.stringify(resp.error)}`);
  assert.ok(resp.result?.structuredContent, `${name} 缺少 structuredContent`);
  assert.equal(
    resp.result.structuredContent.ok,
    true,
    `${name} 期望 ok=true，实际: ${JSON.stringify(resp.result.structuredContent)}`,
  );
  return resp.result.structuredContent.data as T;
}

function assertInvalidRejected(resp: McpRawResp, label: string): void {
  if (resp.error) {
    assert.equal(resp.error.code, -32602, `${label} 期望 JSON-RPC -32602，实际 ${resp.error.code}`);
    return;
  }
  assert.equal(resp.result?.isError, true, `${label} 必须被拒收`);
  assert.equal(
    resp.result?.structuredContent?.error?.['code'],
    ERROR_CODES.INVALID_INPUT,
    `${label} 期望 INVALID_INPUT，实际 ${JSON.stringify(resp.result?.structuredContent?.error)}`,
  );
}

test('W3A-1 & W3A-2：精确 10 工具与 visibility 契约 + 11 视图注册 + 全部废弃动作/字段负向拒收', async () => {
  const dir = makeTempDir('ovsr-w3a-surface-');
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

  const registry = new DriverRegistry()
    .registerAdapter(createFakeDriver({ id: 'agy-acp' }))
    .registerAdapter(createFakeDriver({ id: 'codex-gpt' }));
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });
    const listResp = (await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })) as unknown as {
      result: { tools: Array<{ name: string; _meta?: { ui?: { visibility?: string[] } } }> };
    };
    const tools = listResp.result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      [...CANONICAL_TOOL_NAMES],
      'tools/list 必须精确返回 10 个规范工具',
    );
    assert.equal(QUERY_VIEWS.length, 11);
    assert.ok(QUERY_VIEWS.includes('workers'));

    const expectedDefs = buildCanonicalToolDefinitions('next');
    for (const def of expectedDefs) {
      const actual = tools.find((t) => t.name === def.name);
      assert.ok(actual, `缺少工具 ${def.name}`);
      assert.deepEqual(
        actual._meta?.ui?.visibility,
        def._meta?.ui?.visibility,
        `${def.name} visibility 必须与权威定义一致`,
      );
    }

    let seq = 10;
    // 1. overseer_case 废弃动作与字段全拒收
    for (const [label, args] of [
      ['case.start', { action: 'start', requestId: 'r-1', brief: 'x', projectPath: repoDir }],
      ['case.pause', { action: 'pause', requestId: 'r-2', caseId: 'case-1', expectedRevision: 1 }],
      ['case.resume', { action: 'resume', requestId: 'r-3', caseId: 'case-1', expectedRevision: 1 }],
      ['case.release', { action: 'release', requestId: 'r-4', caseId: 'case-1', expectedRevision: 1, runId: 'run-1' }],
      [
        'case.open.template',
        {
          action: 'open',
          requestId: 'r-5',
          brief: 'x',
          template: 'consult',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      ],
      [
        'case.open.retention',
        {
          action: 'open',
          requestId: 'r-6',
          brief: 'x',
          retention: 'standby',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      ],
      [
        'case.open.startMode',
        {
          action: 'open',
          requestId: 'r-7',
          brief: 'x',
          startMode: 'blind_parallel',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      ],
      [
        'case.open.independentReview',
        {
          action: 'open',
          requestId: 'r-8',
          brief: 'x',
          independentReview: true,
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      ],
      [
        'case.open.salonEnd',
        {
          action: 'open',
          requestId: 'r-9',
          brief: 'x',
          salonEnd: 'unanimous',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
        },
      ],
      [
        'case.open.member.canHandover',
        {
          action: 'open',
          requestId: 'r-10',
          brief: 'x',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'writer', adapter: 'agy-acp', canHandover: true }],
        },
      ],
      [
        'case.step.messageScope',
        {
          action: 'step',
          requestId: 'r-11',
          caseId: 'case-1',
          expectedRevision: 1,
          message: 'hi',
          messageScope: 'broadcast',
        },
      ],
      [
        'case.step.historyScope',
        {
          action: 'step',
          requestId: 'r-12',
          caseId: 'case-1',
          expectedRevision: 1,
          next: 'continue',
          historyScope: 'self_only',
        },
      ],
      [
        'case.step.next.publish',
        {
          action: 'step',
          requestId: 'r-13',
          caseId: 'case-1',
          expectedRevision: 1,
          next: 'publish',
        },
      ],
      [
        'case.close.acceptVersion',
        {
          action: 'close',
          requestId: 'r-14',
          caseId: 'case-1',
          expectedRevision: 1,
          acceptVersion: 1,
        },
      ],
      [
        'case.close.reviewId',
        {
          action: 'close',
          requestId: 'r-15',
          caseId: 'case-1',
          expectedRevision: 1,
          reviewId: 1,
        },
      ],
    ] as const) {
      assertInvalidRejected(await callRaw(mcp, seq++, 'overseer_case', { ...args }), label);
    }

    // 2. overseer_dispatch 废弃字段与身份混用全拒收
    for (const [label, args] of [
      ['dispatch.retention', { requestId: 'd-1', brief: 'x', retention: 'standby', projectPath: repoDir }],
      ['dispatch.prompt', { requestId: 'd-2', prompt: 'x', projectPath: repoDir }],
      ['dispatch.confirmedStopped', { action: 'release', requestId: 'd-3', runId: 'run-1', confirmedStopped: true }],
      ['dispatch.maxRuns', { requestId: 'd-4', brief: 'x', maxRuns: 5, projectPath: repoDir }],
      ['dispatch.workerId.slot', { requestId: 'd-5', workerId: 'gpt-expert', brief: 'x' }],
      ['dispatch.profile.wrk', { requestId: 'd-6', profile: 'wrk-11111111-1111-1111-1111-111111111111', brief: 'x', projectPath: repoDir }],
      ['dispatch.keep+ephemeral', { requestId: 'd-7', brief: 'x', adapter: 'codex-gpt', keep: true, ephemeral: true, projectPath: repoDir }],
    ] as const) {
      assertInvalidRejected(await callRaw(mcp, seq++, 'overseer_dispatch', { ...args }), label);
    }

    // 3. overseer_submit_wait 拒绝非提交动作
    for (const [label, args] of [
      ['sw.case.start', { action: 'start', requestId: 'sw-1', brief: 'x', projectPath: repoDir }],
      ['sw.case.resume', { action: 'resume', requestId: 'sw-2', caseId: 'case-1', expectedRevision: 1 }],
      ['sw.case.close', { action: 'close', requestId: 'sw-3', caseId: 'case-1', expectedRevision: 1 }],
      ['sw.dispatch.retire', { action: 'retire', requestId: 'sw-4', workerId: 'wrk-11111111-1111-1111-1111-111111111111' }],
      ['sw.dispatch.release', { action: 'release', requestId: 'sw-5', runId: 'run-1' }],
    ] as const) {
      assertInvalidRejected(await callRaw(mcp, seq++, 'overseer_submit_wait', { ...args }), label);
    }
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W3A-3：单发（keep:false 自动退役保工件）→ sources:[{runId}] → case(open, verify_loop) 写审闭环 → case(close)', async () => {
  const dir = makeTempDir('ovsr-w3a-verify-loop-');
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

  const agyFake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: {
      autoSettle: true,
      settleDelayMs: 15,
      outcome: {
        status: 'completed',
        summary: '已完成调研与实现',
        reportText: '# 调研结论\n已确认核心边界与改动点。',
      },
    },
  });
  const codexFake = createFakeDriver({
    id: 'codex-gpt',
    defaultScript: {
      autoSettle: true,
      settleDelayMs: 15,
      outcome: {
        status: 'completed',
        summary: '评审通过',
        reportText: '# 盲审报告\n代码与契约一致。\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      },
    },
  });
  const registry = new DriverRegistry().registerAdapter(agyFake).registerAdapter(codexFake);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 20 });

    // 1. 独立单发（默认 keep:false），经 submit_wait 按 run 追踪并自动退役但保留 report.md 工件
    const oneShotWait = await callOk<{
      timedOut: boolean;
      items: Array<Record<string, unknown>>;
      receipt: Record<string, unknown>;
    }>(mcp, 1, 'overseer_submit_wait', {
      requestId: 'req-w3a-oneshot-1',
      adapter: 'agy-acp',
      purpose: 'research',
      brief: '梳理模块边界供后续写审参考',
      projectPath: repoDir,
      timeoutSec: 15,
    });
    assert.equal(oneShotWait.timedOut, false);
    assert.equal(oneShotWait.items.length, 1);
    assert.equal(oneShotWait.items[0]!['kind'], 'run');
    assert.equal(oneShotWait.items[0]!['state'], 'settled');
    const oneShotRunId = String(oneShotWait.receipt['runId']);
    const oneShotWorkerId = String(oneShotWait.receipt['workerId']);
    assert.ok(oneShotWorkerId.startsWith('wrk-'));
    assert.equal(oneShotWait.items[0]!['workerId'], oneShotWorkerId);
    assert.equal(typeof oneShotWait.items[0]!['revision'], 'number');

    await waitUntil(() => sidecar.store?.queryCaseStatus(oneShotWorkerId)?.state === 'closed');
    const reportPath = path.join(layout.runsDir, oneShotRunId, 'report.md');
    assert.equal(fs.existsSync(reportPath), true, '自动退役后必须保留 runs-v4/<runId>/report.md 工件');

    // 2. 以 sources:[{ runId }] 喂入 verify_loop 写审房间，自动跑完写 -> 盲审 -> approve 收敛
    const openWait = await callOk<{
      timedOut: boolean;
      items: Array<Record<string, unknown>>;
      receipt: Record<string, unknown>;
    }>(mcp, 2, 'overseer_submit_wait', {
      action: 'open',
      requestId: 'req-w3a-vl-open',
      brief: '按调研结论实现并独立盲审',
      policy: 'verify_loop',
      blind: true,
      projectPath: repoDir,
      sources: [{ runId: oneShotRunId }],
      members: [
        { id: 'w1', role: 'author', access: 'write', purpose: 'implement', adapter: 'agy-acp' },
        { id: 'r1', role: 'reviewer', access: 'read', purpose: 'review', adapter: 'codex-gpt' },
      ],
      timeoutSec: 15,
    });
    assert.equal(openWait.timedOut, false);
    assert.equal(openWait.items.length, 1);
    assert.equal(openWait.items[0]!['kind'], 'case');
    assert.equal(openWait.items[0]!['state'], 'standby');
    const exitObj = openWait.items[0]!['exit'] as Record<string, unknown> | undefined;
    assert.ok(exitObj, 'verify_loop 审批收敛必须透出 exit 事实');
    assert.equal(exitObj['class'], 'converged');
    assert.equal(exitObj['reason'], 'review_approved');
    assert.equal(openWait.receipt['executed'], true, 'case(open) 回执必须透出 executed: true');
    const caseId = String(openWait.receipt['caseId']);

    const caseDetail = await callOk<{
      state: string;
      revision: number;
      runs: Array<{ memberId: string; status: string }>;
    }>(mcp, 3, 'overseer_query', { view: 'case_detail', caseId });
    assert.equal(caseDetail.state, 'waiting');
    assert.ok(caseDetail.runs.some((r) => r.memberId === 'w1' && r.status === 'completed'));
    assert.ok(caseDetail.runs.some((r) => r.memberId === 'r1' && r.status === 'completed'));

    // 3. 显式关房
    const closeData = await callOk<{ state: string; caseId: string }>(mcp, 4, 'overseer_case', {
      action: 'close',
      requestId: 'req-w3a-vl-close',
      caseId,
      expectedRevision: caseDetail.revision,
      reason: 'verified_and_accepted',
      summary: '写审闭环通过',
    });
    assert.equal(closeData.state, 'closed');
    assert.equal(closeData.caseId, caseId);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W3A-4：持久 Worker → workers 视图发现 → 房外续问(run追踪透出workerId/revision) → 借入房间 → step纯调席同步回执 → stop(workerId) → release(runId) → close → retire', async () => {
  const dir = makeTempDir('ovsr-w3a-persistent-');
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

  let manualCodex = false;
  const agyFake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: { autoSettle: false },
  });
  const codexFake = createFakeDriver({
    id: 'codex-gpt',
    defaultScript: { autoSettle: false },
    onStart: (controller) => {
      if (!manualCodex) {
        setTimeout(() => {
          controller.complete({ summary: '顾问回应完成', reportText: '顾问意见' });
        }, 15);
      }
    },
  });
  const registry = new DriverRegistry().registerAdapter(agyFake).registerAdapter(codexFake);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 20 });

    // 1. 创建持久 Worker（keep: true），首轮完成落 idle
    const created = await callOk<{ workerId: string; runId: string; keep: boolean }>(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-w3a-keep-1',
      adapter: 'codex-gpt',
      purpose: 'consult',
      keep: true,
      brief: '长期探索：第一问',
      projectPath: repoDir,
    });
    assert.equal(created.keep, true);
    const workerId = created.workerId;
    assert.ok(workerId.startsWith('wrk-'));

    const firstWait = await callOk<{ items: Array<Record<string, unknown>> }>(mcp, 2, 'overseer_wait', {
      requestIds: ['req-w3a-keep-1'],
      mode: 'all',
      timeoutSec: 15,
    });
    assert.equal(firstWait.items[0]!['kind'], 'run');
    assert.equal(firstWait.items[0]!['state'], 'settled');
    assert.equal(firstWait.items[0]!['workerId'], workerId);

    // 2. 通过 workers 视图发现空闲持久 Worker
    const workersView = await callOk<{ workers: Array<Record<string, unknown>> }>(mcp, 3, 'overseer_query', {
      view: 'workers',
      projectPath: repoDir,
      keep: true,
      state: 'idle',
      leased: false,
    });
    const foundWorker = workersView.workers.find((w) => w['workerId'] === workerId);
    assert.ok(foundWorker, 'workers 视图应发现该空闲持久 Worker');
    assert.equal(foundWorker['keep'], true);
    assert.equal(foundWorker['runtimeState'], 'idle');

    // 3. 房外续问（经 submit_wait 按 runId 追踪并透出 workerId 与递增 revision）
    const contWait = await callOk<{
      timedOut: boolean;
      items: Array<Record<string, unknown>>;
      receipt: Record<string, unknown>;
    }>(mcp, 4, 'overseer_submit_wait', {
      requestId: 'req-w3a-keep-2',
      workerId,
      brief: '长期探索：第二问（房外续问）',
      timeoutSec: 15,
    });
    assert.equal(contWait.timedOut, false);
    assert.equal(contWait.items[0]!['kind'], 'run');
    assert.equal(contWait.items[0]!['state'], 'settled');
    assert.equal(contWait.items[0]!['workerId'], workerId);
    assert.ok(Number(contWait.items[0]!['revision']) >= 2, '续问后 worker revision 应递增');
    assert.equal(contWait.receipt['workerId'], workerId);

    // 4. 借入该持久 Worker 开房（先设为手动控制便于验证纯调席不等待旧段 + stop(workerId)）
    manualCodex = true;
    const roomOpen = await callOk<{ caseId: string; revision: number; runIds: string[] }>(mcp, 5, 'overseer_case', {
      action: 'open',
      requestId: 'req-w3a-room-open',
      brief: '借入持久顾问协作讨论',
      projectPath: repoDir,
      members: [
        { id: 'lead', role: 'advisor', workerId },
        { id: 'helper', role: 'advisor', adapter: 'agy-acp' },
      ],
    });
    const roomCaseId = roomOpen.caseId;
    assert.equal(roomOpen.runIds.length, 2);

    // 完成本段两席，房间落 waiting
    for (const rid of roomOpen.runIds) {
      codexFake.getController(rid)?.complete({ summary: 'lead done', reportText: 'lead ok' });
      agyFake.getController(rid)?.complete({ summary: 'helper done', reportText: 'helper ok' });
    }
    await waitUntil(() => sidecar.store?.queryCaseStatus(roomCaseId)?.state === 'waiting');
    const waitStatus = await callOk<{ revision: number }>(mcp, 6, 'overseer_query', {
      view: 'case_status',
      caseId: roomCaseId,
    });

    // 5. 纯调席 step（executed: false）经 submit_wait 必须直接同步返回回执，counts.total === 0，绝不等待旧段
    const pureStep = await callOk<{
      timedOut: boolean;
      counts: { total: number };
      items: unknown[];
      nextWait: unknown;
      receipt: Record<string, unknown>;
    }>(mcp, 7, 'overseer_submit_wait', {
      action: 'step',
      requestId: 'req-w3a-step-mutate',
      caseId: roomCaseId,
      expectedRevision: waitStatus.revision,
      addMembers: [{ id: 'extra', role: 'advisor', adapter: 'agy-acp' }],
      removeMembers: ['helper'],
      timeoutSec: 15,
    });
    assert.equal(pureStep.timedOut, false);
    assert.equal(pureStep.counts.total, 0);
    assert.deepEqual(pureStep.items, []);
    assert.equal(pureStep.nextWait, null);
    assert.equal(pureStep.receipt['executed'], false);
    const revAfterMutate = Number(pureStep.receipt['revision']);
    assert.ok(revAfterMutate > waitStatus.revision);

    // 6. 推进一轮让借入 Worker 进入运行态，调用 overseer_stop({ workerId })
    const stepNext = await callOk<{ revision: number; runIds: string[]; executed: boolean }>(mcp, 8, 'overseer_case', {
      action: 'step',
      requestId: 'req-w3a-step-next',
      caseId: roomCaseId,
      expectedRevision: revAfterMutate,
      next: 'continue',
      targetMembers: ['lead'],
      message: '请继续补充边界分析',
    });
    assert.equal(stepNext.executed, true);
    assert.equal(stepNext.runIds.length, 1);
    const activeLeadRunId = stepNext.runIds[0]!;
    await waitUntil(() => Boolean(codexFake.getController(activeLeadRunId)));

    const stopByWorker = await callOk<{ stoppedRunIds?: string[]; runIds?: string[] }>(mcp, 9, 'overseer_stop', {
      requestId: 'req-w3a-stop-wrk',
      workerId,
      reason: 'host_interrupt',
    });
    assert.ok(stopByWorker, 'overseer_stop({ workerId }) 必须成功');
    await waitUntil(() => {
      const s = sidecar.store?.queryRunStatus(activeLeadRunId)?.status;
      return s === 'cancelled' || s === 'unknown';
    });

    // 7. 模拟未释放 unknown 占位，验证统一 overseer_dispatch({ action: 'release', requestId, runId }) 无需 caseId/expectedRevision/confirmedStopped
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(`UPDATE runs SET status = 'unknown', reason = 'stop_timeout', released_at = NULL WHERE id = ?`)
        .run(activeLeadRunId);
    } finally {
      rawDb.close();
    }
    const releaseRes = await callOk<{ accepted: boolean; action: string; runId: string; releasedAt: string }>(
      mcp,
      10,
      'overseer_dispatch',
      {
        action: 'release',
        requestId: 'req-w3a-release-run',
        runId: activeLeadRunId,
        reason: 'verified_stopped',
        note: '人工核验已退出',
      },
    );
    assert.equal(releaseRes.accepted, true);
    assert.equal(releaseRes.action, 'release');
    assert.equal(releaseRes.runId, activeLeadRunId);
    assert.equal(typeof releaseRes.releasedAt, 'string');
    assert.ok(sidecar.store?.queryRunStatus(activeLeadRunId)?.releasedAt);

    // 8. 关房解除租借 → 退役持久 Worker
    const roomBeforeClose = await callOk<{ revision: number }>(mcp, 11, 'overseer_query', {
      view: 'case_status',
      caseId: roomCaseId,
    });
    const closedRoom = await callOk<{ state: string }>(mcp, 12, 'overseer_case', {
      action: 'close',
      requestId: 'req-w3a-room-close',
      caseId: roomCaseId,
      expectedRevision: roomBeforeClose.revision,
      reason: 'done',
    });
    assert.equal(closedRoom.state, 'closed');

    const retired = await callOk<{ action: string; state: string; workerId: string }>(mcp, 13, 'overseer_dispatch', {
      action: 'retire',
      requestId: 'req-w3a-retire-wrk',
      workerId,
      reason: 'task_complete',
    });
    assert.equal(retired.action, 'retire');
    assert.equal(retired.state, 'closed');
    assert.equal(retired.workerId, workerId);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
