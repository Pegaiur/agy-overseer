// tests/integration/w2-turn-spec-and-max-runs.test.ts — W2 端到端集成测试：历史 maxRuns 65..100 读取/恢复/MCP+Store 同号重放与非重放新建拒收

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  normalizeSingleDispatch,
} from '@ovsr/protocol';
import { createRuntimeLayout, foldFrozenCwdKey, probeWorkspace } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { buildMultiMemberPromptBundle, startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callMcpToolRaw(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  error?: { code: number; message: string; data?: unknown };
  result?: {
    isError?: boolean;
    structuredContent: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> };
  };
}> {
  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(resp, `工具 ${name} 必须返回响应`);
  return resp as {
    error?: { code: number; message: string; data?: unknown };
    result?: {
      isError?: boolean;
      structuredContent: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> };
    };
  };
}

test('W2 全链路：MCP -> Sidecar -> Store 历史 maxRuns=65..100 读取/resume/同号重放与新建拒收闭环', async () => {
  const dir = makeTempDir('ovsr-w2-maxruns-');
  const workspaceDir = path.join(dir, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  // 使用标准驱动名 agy-acp 的假驱动，避免触发额外探测依赖
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    defaultScript: {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'ok', reportText: 'ok\n\n```ovsr-action\n{"action":"complete"}\n```' },
    },
  });
  const registry = new DriverRegistry().registerAdapter(fakeAgy);
  const probe = await probeWorkspace(workspaceDir);
  const foldedCwd = foldFrozenCwdKey(workspaceDir);

  // 先初始化 schema 并通过原生 SQLite 连接写入两笔历史 65..100 Case（单发 maxRuns=80 与多成员 consult maxRuns=88）
  const initStore = await openStore(layout.dbPath);
  initStore.close();
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(layout.dbPath);
  const now = new Date().toISOString();
  const legacySinglePlan = normalizeSingleDispatch(
    { brief: '历史单发预算80', adapter: 'agy-acp', purpose: 'research', maxRuns: 80 },
    { allowLegacyMaxRuns: true },
  );
  const legacySingleCaseId = 'case-legacy-single-80';
  const legacySingleRunId = 'run-legacy-single-80';
  const legacySingleReqId = 'req-legacy-single-80';
  rawDb
    .prepare(
      `INSERT INTO workspaces (
         id, checkout_key, checkout_root, repo_key, kind, base_commit,
         lifecycle_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'direct', NULL, '{}', ?, ?)`,
    )
    .run('ws-legacy-1', probe.checkoutKey, probe.checkoutRoot, probe.repoKey, now, now);

  rawDb
    .prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'single', 'proj-legacy', ?, '历史单发', '历史单发预算80',
                 NULL, NULL, ?, ?, 'waiting', 'manual_pause', 2, 1, 79, '{}', 0, 0, ?, ?, NULL)`,
    )
    .run(
      legacySingleCaseId,
      probe.checkoutRoot,
      JSON.stringify({ maxRuns: 80, maxReworks: 0, pendingWakes: [], caseCwd: probe.cwd, caseCwdRel: probe.cwdRel }),
      JSON.stringify([{ id: 'm1', role: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: false }]),
      now,
      now,
    );
  const singleCtrlRes = rawDb
    .prepare(
      `INSERT INTO posts (
         case_id, segment, kind, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, 1, 'control', ?, ?, ?, ?)`,
    )
    .run(
      legacySingleCaseId,
      legacySingleReqId,
      JSON.stringify({
        action: 'start',
        template: 'single',
        ephemeralTriState: true,
        canonicalIntent: legacySinglePlan.canonicalIntent,
        frozenCwd: foldedCwd,
        intent: { adapter: 'agy-acp', explicitAdapter: 'agy-acp', explicitPurpose: 'research' },
      }),
      JSON.stringify({
        accepted: true,
        requestId: legacySingleReqId,
        caseId: legacySingleCaseId,
        runId: legacySingleRunId,
        segment: 1,
        revision: 1,
        waitId: `${legacySingleCaseId}.s1`,
      }),
      now,
    );
  rawDb
    .prepare(
      `INSERT INTO runs (
         id, case_id, segment, trigger_post_id, member_id, workspace_id,
         adapter, purpose, access, instance_id, status, send_state,
         input_json, execution_json, binding_json, result_json,
         created_at, updated_at, ended_at, released_at
       ) VALUES (?, ?, 1, ?, 'm1', 'ws-legacy-1', 'agy-acp', 'research', 'read', 'sc-old',
                 'cancelled', 'none', '{"brief":"历史单发预算80"}', '{}', '{}', '{}', ?, ?, ?, ?)`,
    )
    .run(legacySingleRunId, legacySingleCaseId, Number(singleCtrlRes.lastInsertRowid), now, now, now, now);

  // 历史多成员 consult Case（maxRuns = 88，剩余 86）
  const legacyMultiInput = {
    template: 'consult' as const,
    brief: '历史多席预算88',
    maxRuns: 88,
    codexDefaultEphemeral: true,
    members: [
      { id: 'a1', adapter: 'agy-acp', workerId: 'agy-acp' },
      { id: 'a2', adapter: 'agy-acp', workerId: 'agy-acp' },
    ],
  };
  const legacyMultiPlan = compileCasePlan(legacyMultiInput, {
    defaultProtocolVersion: 1,
    allowLegacyMaxRuns: true,
  });
  const legacyMultiCaseId = 'case-legacy-multi-88';
  const legacyMultiReqId = 'req-legacy-multi-88';
  rawDb
    .prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief,
         actor_subject, conversation_id, config_json, members_json,
         state, reason, revision, segment, remaining_runs,
         return_holds_json, current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'consult', 'proj-legacy', ?, '历史多席', '历史多席预算88',
                 NULL, NULL, ?, ?, 'waiting', 'manual_pause', 2, 1, 86, '{}', 0, 0, ?, ?, NULL)`,
    )
    .run(
      legacyMultiCaseId,
      probe.checkoutRoot,
      JSON.stringify({
        protocolVersion: 1,
        maxRuns: 88,
        maxReworks: 0,
        startMode: 'blind_parallel',
        independentReview: false,
        peerMode: 'inline',
        pendingWakes: [],
        caseCwd: probe.cwd,
        caseCwdRel: probe.cwdRel,
      }),
      JSON.stringify(legacyMultiPlan.members),
      now,
      now,
    );
  rawDb
    .prepare(
      `INSERT INTO posts (
         case_id, segment, kind, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, 1, 'control', ?, ?, ?, ?)`,
    )
    .run(
      legacyMultiCaseId,
      legacyMultiReqId,
      JSON.stringify({
        action: 'start',
        template: 'consult',
        ephemeralTriState: true,
        canonicalIntent: legacyMultiPlan.canonicalIntent,
        frozenCwd: foldedCwd,
        intent: {
          members: [
            { id: 'a1', adapter: 'agy-acp', explicitAdapter: 'agy-acp', workerId: 'agy-acp' },
            { id: 'a2', adapter: 'agy-acp', explicitAdapter: 'agy-acp', workerId: 'agy-acp' },
          ],
        },
      }),
      JSON.stringify({
        accepted: true,
        requestId: legacyMultiReqId,
        caseId: legacyMultiCaseId,
        template: 'consult',
        revision: 1,
        segment: 1,
        waitId: `${legacyMultiCaseId}.s1`,
        runIds: ['run-lm-1', 'run-lm-2'],
        solicitPostId: null,
      }),
      now,
    );
  rawDb.close();

  const seedStore = await openStore(layout.dbPath);

  // Store 层直测：1) 同号重放 65..100 放行；2) 非重放新建 65..100 立即 Fail-Closed INVALID_INPUT
  const directReplaySingle = seedStore.startCase({
    requestId: legacySingleReqId,
    instanceId: 'sc-test',
    projectId: 'proj-legacy',
    projectRoot: probe.checkoutRoot,
    frozenCwd: workspaceDir,
    workspace: probe,
    title: '历史单发',
    brief: '历史单发预算80',
    adapter: 'agy-acp',
    purpose: 'research',
    access: 'read',
    maxRuns: 80,
    canonicalIntent: legacySinglePlan.canonicalIntent,
  });
  assert.equal(directReplaySingle.replayed, true);
  assert.equal(directReplaySingle.caseId, legacySingleCaseId);

  assert.throws(
    () =>
      seedStore.startCase({
        requestId: 'req-store-new-65',
        instanceId: 'sc-test',
        projectId: 'proj-legacy',
        projectRoot: probe.checkoutRoot,
        frozenCwd: workspaceDir,
        workspace: probe,
        title: '新建超限',
        brief: '新建单发65',
        adapter: 'agy-acp',
        purpose: 'research',
        access: 'read',
        maxRuns: 65,
        canonicalIntent: '{"new":65}',
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_max_runs',
  );

  const directReplayMulti = seedStore.startCase({
    requestId: legacyMultiReqId,
    instanceId: 'sc-test',
    projectId: 'proj-legacy',
    projectRoot: probe.checkoutRoot,
    frozenCwd: workspaceDir,
    workspace: probe,
    planInput: legacyMultiInput,
  });
  assert.equal(directReplayMulti.replayed, true);
  assert.equal(directReplayMulti.caseId, legacyMultiCaseId);

  assert.throws(
    () =>
      seedStore.startCase({
        requestId: 'req-store-multi-new-65',
        instanceId: 'sc-test',
        projectId: 'proj-legacy',
        projectRoot: probe.checkoutRoot,
        frozenCwd: workspaceDir,
        workspace: probe,
        planInput: { ...legacyMultiInput, maxRuns: 65 },
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_max_runs',
  );

  seedStore.close();

  // 拉起真实 Sidecar + MCP Server 验收全链路
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });
  const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 30 });

  try {
    // 1. 历史 65..100 读取（case_status / case_detail）保留原剩余预算，禁静默截断
    const stSingle = await callMcpToolRaw(mcp, 1, 'overseer_query', {
      view: 'case_status',
      caseId: legacySingleCaseId,
    });
    assert.equal(stSingle.result?.structuredContent.ok, true);
    assert.equal(stSingle.result?.structuredContent.data?.['remainingRuns'], 79);

    const detMulti = await callMcpToolRaw(mcp, 2, 'overseer_query', {
      view: 'case_detail',
      caseId: legacyMultiCaseId,
    });
    assert.equal(detMulti.result?.structuredContent.ok, true);
    const detConfig = detMulti.result?.structuredContent.data?.['config'] as Record<string, unknown>;
    assert.equal(detConfig['maxRuns'], 88);
    assert.equal(detMulti.result?.structuredContent.data?.['remainingRuns'], 86);

    // 2. 历史 65..100 经 MCP resume 重编译 CasePlan 正常通过且保留原预算（单发 79->78，多席 consult 86->84，绝不截断到 64）
    const resSingle = await callMcpToolRaw(mcp, 3, 'overseer_case', {
      action: 'resume',
      requestId: 'req-resume-legacy-80',
      caseId: legacySingleCaseId,
      expectedRevision: 2,
      next: 'continue',
      message: '历史 80 预算案续跑',
    });
    assert.equal(resSingle.result?.structuredContent.ok, true);
    const stAfterResume = await callMcpToolRaw(mcp, 4, 'overseer_query', {
      view: 'case_status',
      caseId: legacySingleCaseId,
    });
    assert.equal(stAfterResume.result?.structuredContent.data?.['remainingRuns'], 78);

    const resMulti = await callMcpToolRaw(mcp, 40, 'overseer_case', {
      action: 'resume',
      requestId: 'req-resume-legacy-88',
      caseId: legacyMultiCaseId,
      expectedRevision: 2,
      next: 'continue',
      targetMembers: ['a1', 'a2'],
      message: '历史 88 多席预算案续跑',
    });
    assert.equal(resMulti.result?.structuredContent.ok, true);
    const stMultiAfterResume = await callMcpToolRaw(mcp, 41, 'overseer_query', {
      view: 'case_status',
      caseId: legacyMultiCaseId,
    });
    assert.equal(stMultiAfterResume.result?.structuredContent.data?.['remainingRuns'], 84);

    // 3. MCP 同号幂等重放历史 maxRuns=80（overseer_dispatch & overseer_submit_wait）与 maxRuns=88（overseer_case）均命中重放
    const mcpReplaySingle = await callMcpToolRaw(mcp, 5, 'overseer_dispatch', {
      requestId: legacySingleReqId,
      brief: '历史单发预算80',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      maxRuns: 80,
    });
    assert.equal(mcpReplaySingle.error, undefined);
    assert.equal(mcpReplaySingle.result?.structuredContent.ok, true);
    assert.equal(mcpReplaySingle.result?.structuredContent.data?.['replayed'], true);
    assert.equal(mcpReplaySingle.result?.structuredContent.data?.['caseId'], legacySingleCaseId);

    const mcpReplaySubmitWait = await callMcpToolRaw(mcp, 50, 'overseer_submit_wait', {
      requestId: legacySingleReqId,
      brief: '历史单发预算80',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      maxRuns: 80,
      timeoutSec: 5,
    });
    assert.equal(mcpReplaySubmitWait.error, undefined);
    assert.equal(mcpReplaySubmitWait.result?.structuredContent.ok, true);
    const swReceipt = mcpReplaySubmitWait.result?.structuredContent.data?.['receipt'] as Record<string, unknown>;
    assert.equal(swReceipt?.['replayed'], true);
    assert.equal(swReceipt?.['caseId'], legacySingleCaseId);

    // 同号但变更 maxRuns -> REQUEST_CONFLICT（绝不静默通过）
    const mcpConflictSingle = await callMcpToolRaw(mcp, 6, 'overseer_dispatch', {
      requestId: legacySingleReqId,
      brief: '历史单发预算80',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      maxRuns: 81,
    });
    assert.equal(mcpConflictSingle.result?.isError, true);
    assert.equal(mcpConflictSingle.result?.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);

    const mcpReplayMulti = await callMcpToolRaw(mcp, 7, 'overseer_case', {
      action: 'start',
      requestId: legacyMultiReqId,
      template: 'consult',
      brief: '历史多席预算88',
      projectPath: workspaceDir,
      maxRuns: 88,
      members: [
        { id: 'a1', adapter: 'agy-acp', workerId: 'agy-acp' },
        { id: 'a2', adapter: 'agy-acp', workerId: 'agy-acp' },
      ],
    });
    assert.equal(mcpReplayMulti.error, undefined);
    assert.equal(mcpReplayMulti.result?.structuredContent.ok, true);
    assert.equal(mcpReplayMulti.result?.structuredContent.data?.['replayed'], true);
    assert.equal(mcpReplayMulti.result?.structuredContent.data?.['caseId'], legacyMultiCaseId);

    // 4. 真正的新建请求传 65..100（全路径 Fail-Closed 拒收且零入账）：
    // 4a. 无 requestId 的 dispatch 传 65 -> MCP 入口直接 -32602
    const noReqDispatch65 = await callMcpToolRaw(mcp, 8, 'overseer_dispatch', {
      brief: '无号超限',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      maxRuns: 65,
    });
    assert.equal(noReqDispatch65.error?.code, -32602);

    // 4b. 带全新 requestId 的 dispatch 传 65 -> 透传幂等查询未命中 -> Sidecar Fail-Closed INVALID_INPUT
    const newDispatch65 = await callMcpToolRaw(mcp, 9, 'overseer_dispatch', {
      requestId: 'req-brand-new-dispatch-65',
      brief: '新建单发65',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      maxRuns: 65,
    });
    assert.equal(newDispatch65.result?.isError, true);
    assert.equal(newDispatch65.result?.structuredContent.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(newDispatch65.result?.structuredContent.error?.['reason'], 'invalid_max_runs');

    // 4c. 带全新 requestId 的 case(start) 单发（顶层与 config.maxRuns）与多成员传 65 -> Fail-Closed INVALID_INPUT
    const newCaseSingleCfg65 = await callMcpToolRaw(mcp, 10, 'overseer_case', {
      action: 'start',
      requestId: 'req-brand-new-case-single-cfg-65',
      brief: '新建单发config65',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      config: { maxRuns: 65 },
    });
    assert.equal(newCaseSingleCfg65.result?.isError, true);
    assert.equal(newCaseSingleCfg65.result?.structuredContent.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(newCaseSingleCfg65.result?.structuredContent.error?.['reason'], 'invalid_max_runs');

    const newCaseMulti65 = await callMcpToolRaw(mcp, 11, 'overseer_case', {
      action: 'start',
      requestId: 'req-brand-new-case-multi-65',
      template: 'consult',
      brief: '新建多席65',
      projectPath: workspaceDir,
      maxRuns: 65,
      members: [{ id: 'a1', adapter: 'agy-acp', workerId: 'agy-acp' }],
    });
    assert.equal(newCaseMulti65.result?.isError, true);
    assert.equal(newCaseMulti65.result?.structuredContent.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(newCaseMulti65.result?.structuredContent.error?.['reason'], 'invalid_max_runs');

    // 4d. submit_wait 传全新 requestId + maxRuns: 65 -> Fail-Closed INVALID_INPUT
    const newSw65 = await callMcpToolRaw(mcp, 12, 'overseer_submit_wait', {
      requestId: 'req-brand-new-sw-65',
      brief: '新建submit_wait65',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      maxRuns: 65,
      timeoutSec: 5,
    });
    assert.equal(newSw65.result?.isError, true);
    assert.equal(newSw65.result?.structuredContent.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(newSw65.result?.structuredContent.error?.['reason'], 'invalid_max_runs');

    // 4e. 超过历史上限 100（如 101，即便带 requestId）在 MCP 入口立即 -32602
    const over100 = await callMcpToolRaw(mcp, 13, 'overseer_dispatch', {
      requestId: 'req-over-100',
      brief: '超历史上限',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      maxRuns: 101,
    });
    assert.equal(over100.error?.code, -32602);

    // 4f. 核实所有被拒新建请求均未落库（零副作用）
    for (const reqId of [
      'req-brand-new-dispatch-65',
      'req-brand-new-case-single-cfg-65',
      'req-brand-new-case-multi-65',
      'req-brand-new-sw-65',
    ]) {
      const q = await callMcpToolRaw(mcp, 20, 'overseer_query', { view: 'request', requestId: reqId });
      assert.equal(q.result?.isError, true);
      assert.equal(q.result?.structuredContent.error?.['code'], ERROR_CODES.NOT_FOUND);
    }

    // 5. 边界值 maxRuns=64 合法新建请求正常受理
    const ok64 = await callMcpToolRaw(mcp, 14, 'overseer_dispatch', {
      requestId: 'req-ok-64',
      brief: '边界64正常受理',
      adapter: 'agy-acp',
      projectPath: workspaceDir,
      maxRuns: 64,
    });
    assert.equal(ok64.error, undefined);
    assert.equal(ok64.result?.structuredContent.ok, true);
    assert.equal(ok64.result?.structuredContent.data?.['replayed'], false);

    // 6. 回归 1：W1 历史无 members 的单发 case(start) + config.maxRuns=4（W1 按默认 maxRuns=1 落账）在 W2 同号重放仍返 replayed:true；
    //    W2 新建的 config.maxRuns=4 按 4 落账且改传 config.maxRuns=5 报 REQUEST_CONFLICT
    const w1CompatPlan = normalizeSingleDispatch({
      brief: 'W1 历史 config.maxRuns 兼容',
      adapter: 'agy-acp',
      purpose: 'research',
      maxRuns: 1,
    });
    const w1CompatReqId = 'req-w1-cfg-maxruns-4';
    const w1CompatCaseId = 'case-w1-cfg-maxruns-4';
    const rawDbCompat = new DatabaseSync(layout.dbPath);
    rawDbCompat
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           actor_subject, conversation_id, config_json, members_json,
           state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at, closed_at
         ) VALUES (?, 'single', 'proj-legacy', ?, 'W1兼容', 'W1 历史 config.maxRuns 兼容',
                   NULL, NULL, '{"maxRuns":1,"maxReworks":0,"pendingWakes":[]}',
                   '[{"id":"m1","role":"worker","adapter":"agy-acp","purpose":"research","access":"read","inlinePeer":false}]',
                   'closed', 'single_completed', 2, 1, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(w1CompatCaseId, probe.checkoutRoot, now, now, now);
    rawDbCompat
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, 1, 'control', ?, ?, ?, ?)`,
      )
      .run(
        w1CompatCaseId,
        w1CompatReqId,
        JSON.stringify({
          action: 'start',
          template: 'single',
          ephemeralTriState: true,
          canonicalIntent: w1CompatPlan.canonicalIntent,
          frozenCwd: foldedCwd,
          intent: { adapter: 'agy-acp', explicitAdapter: 'agy-acp', explicitPurpose: 'research' },
        }),
        JSON.stringify({
          accepted: true,
          requestId: w1CompatReqId,
          caseId: w1CompatCaseId,
          runId: 'run-w1-cfg-maxruns-4',
          segment: 1,
          revision: 1,
          waitId: `${w1CompatCaseId}.s1`,
        }),
        now,
      );
    rawDbCompat.close();

    const w1ReplayRes = await callMcpToolRaw(mcp, 60, 'overseer_case', {
      action: 'start',
      requestId: w1CompatReqId,
      brief: 'W1 历史 config.maxRuns 兼容',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      config: { maxRuns: 4 },
    });
    assert.equal(w1ReplayRes.error, undefined);
    assert.equal(w1ReplayRes.result?.structuredContent.ok, true);
    assert.equal(w1ReplayRes.result?.structuredContent.data?.['replayed'], true);
    assert.equal(w1ReplayRes.result?.structuredContent.data?.['caseId'], w1CompatCaseId);

    const w2NewCfg4 = await callMcpToolRaw(mcp, 61, 'overseer_case', {
      action: 'start',
      requestId: 'req-w2-cfg-maxruns-4',
      brief: 'W2 新建 config.maxRuns=4',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      config: { maxRuns: 4 },
    });
    assert.equal(w2NewCfg4.result?.structuredContent.ok, true);
    assert.equal(w2NewCfg4.result?.structuredContent.data?.['replayed'], false);

    const w2Cfg5Conflict = await callMcpToolRaw(mcp, 62, 'overseer_case', {
      action: 'start',
      requestId: 'req-w2-cfg-maxruns-4',
      brief: 'W2 新建 config.maxRuns=4',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      config: { maxRuns: 5 },
    });
    assert.equal(w2Cfg5Conflict.result?.isError, true);
    assert.equal(w2Cfg5Conflict.result?.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);

    // W2 新建 config.maxRuns=1 后，同号改传 2 或 65 均必须报 REQUEST_CONFLICT，绝不可经 W1 兼容分支误判为 replayed:true
    const w2NewCfg1 = await callMcpToolRaw(mcp, 63, 'overseer_case', {
      action: 'start',
      requestId: 'req-w2-cfg-maxruns-1',
      brief: 'W2 新建 config.maxRuns=1',
      adapter: 'agy-acp',
      purpose: 'research',
      projectPath: workspaceDir,
      config: { maxRuns: 1 },
    });
    assert.equal(w2NewCfg1.result?.structuredContent.ok, true);
    assert.equal(w2NewCfg1.result?.structuredContent.data?.['replayed'], false);

    for (const [id, changedMaxRuns] of [[64, 2], [65, 65]] as const) {
      const conflictRes = await callMcpToolRaw(mcp, id, 'overseer_case', {
        action: 'start',
        requestId: 'req-w2-cfg-maxruns-1',
        brief: 'W2 新建 config.maxRuns=1',
        adapter: 'agy-acp',
        purpose: 'research',
        projectPath: workspaceDir,
        config: { maxRuns: changedMaxRuns },
      });
      assert.equal(conflictRes.result?.isError, true, `config.maxRuns 1 -> ${changedMaxRuns} 不得误判重放`);
      assert.equal(conflictRes.result?.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);
    }
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2 盲审回归 2：review_loop 写席 canHandover:true 提示词过滤只读评审席，与结算资格单源一致', async () => {
  const dir = makeTempDir('ovsr-w2-handover-prompt-');
  const repoDir1 = path.join(dir, 'repo1');
  const repoDir2 = path.join(dir, 'repo2');
  fs.mkdirSync(repoDir1, { recursive: true });
  fs.mkdirSync(repoDir2, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer.sqlite'));
  try {
    const probe1 = await probeWorkspace(repoDir1);
    const probe2 = await probeWorkspace(repoDir2);
    const planSingleAuthor = compileCasePlan({
      template: 'review_loop',
      brief: '单作者写审闭环',
      members: [
        { id: 'author', role: 'author', workerId: 'agy-acp', adapter: 'agy-acp', access: 'write', canHandover: true },
        { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
      ],
    });
    const started1 = store.startMultiMemberCase({
      requestId: 'req-ho-1',
      instanceId: 'sc-ho',
      projectId: 'proj-ho-1',
      projectRoot: repoDir1,
      frozenCwd: repoDir1,
      workspace: probe1,
      planInput: {
        template: 'review_loop',
        brief: planSingleAuthor.brief,
        members: planSingleAuthor.members.map((m) => ({
          id: m.id,
          role: m.role,
          workerId: m.workerId,
          adapter: m.adapter,
          access: m.access,
          canHandover: [...m.canHandover],
        })),
      },
      compiledPlan: planSingleAuthor,
    });
    const prompt1 = buildMultiMemberPromptBundle({
      store,
      caseId: started1.caseId,
      segment: 1,
      runId: started1.runIds[0]!,
      memberId: 'author',
      brief: planSingleAuthor.brief,
      plan: planSingleAuthor,
      inlinePeerActive: false,
      allowedAskTargets: [],
      access: 'write',
    });
    assert.equal(prompt1.rawPrompt.includes('"action":"handover"'), false, '无其他写席时不得提示交接给只读评审席');

    const planTwoAuthors = compileCasePlan({
      template: 'review_loop',
      brief: '双作者写审闭环',
      members: [
        { id: 'author1', role: 'author', workerId: 'agy-acp', adapter: 'agy-acp', access: 'write', canHandover: true },
        { id: 'author2', role: 'author', workerId: 'agy-acp', adapter: 'agy-acp', access: 'write' },
        { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
      ],
    });
    const started2 = store.startMultiMemberCase({
      requestId: 'req-ho-2',
      instanceId: 'sc-ho',
      projectId: 'proj-ho-2',
      projectRoot: repoDir2,
      frozenCwd: repoDir2,
      workspace: probe2,
      planInput: {
        template: 'review_loop',
        brief: planTwoAuthors.brief,
        members: planTwoAuthors.members.map((m) => ({
          id: m.id,
          role: m.role,
          workerId: m.workerId,
          adapter: m.adapter,
          access: m.access,
          canHandover: [...m.canHandover],
        })),
      },
      compiledPlan: planTwoAuthors,
    });
    const prompt2 = buildMultiMemberPromptBundle({
      store,
      caseId: started2.caseId,
      segment: 1,
      runId: started2.runIds[0]!,
      memberId: 'author1',
      brief: planTwoAuthors.brief,
      plan: planTwoAuthors,
      inlinePeerActive: false,
      allowedAskTargets: [],
      access: 'write',
    });
    assert.ok(prompt2.rawPrompt.includes('单目标交接（目标白名单：[author2]）'));
    assert.equal(prompt2.rawPrompt.includes('rev1'), false, '写席交接目标白名单不得包含只读评审席 rev1');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
