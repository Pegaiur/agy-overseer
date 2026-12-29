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

    // 2. 历史 V5 65..100 经 V6 MCP case(step) 拒收 legacy_v5_case_readonly，且保留只读与 close 能力
    const stepLegacy = await callMcpToolRaw(mcp, 39, 'overseer_case', {
      action: 'step',
      requestId: 'req-step-legacy-v5',
      caseId: legacyMultiCaseId,
      expectedRevision: 2,
      next: 'continue',
    });
    assert.equal(stepLegacy.result?.isError, true);
    assert.equal(stepLegacy.result?.structuredContent.error?.['reason'], 'legacy_v5_case_readonly');

    const closeLegacySingle = await callMcpToolRaw(mcp, 40, 'overseer_case', {
      action: 'close',
      requestId: 'req-close-legacy-80',
      caseId: legacySingleCaseId,
      expectedRevision: 2,
      summary: '关闭历史 80 预算只读案',
    });
    assert.equal(closeLegacySingle.result?.structuredContent.ok, true);
    assert.equal(closeLegacySingle.result?.structuredContent.data?.['state'], 'closed');

    // 3. V6 MCP 入口严格守住 maxRuns 1..64：>64 立即 -32602 且零落库
    const newCaseOpen65 = await callMcpToolRaw(mcp, 11, 'overseer_case', {
      action: 'open',
      requestId: 'req-brand-new-case-open-65',
      brief: '新建多席65',
      projectPath: workspaceDir,
      maxRuns: 65,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
    });
    assert.equal(newCaseOpen65.error?.code, -32602);

    const newSwOpen65 = await callMcpToolRaw(mcp, 12, 'overseer_submit_wait', {
      action: 'open',
      requestId: 'req-brand-new-sw-65',
      brief: '新建submit_wait65',
      projectPath: workspaceDir,
      maxRuns: 65,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
      timeoutSec: 5,
    });
    assert.equal(newSwOpen65.error?.code, -32602);

    const over100 = await callMcpToolRaw(mcp, 13, 'overseer_case', {
      action: 'open',
      requestId: 'req-over-100',
      brief: '超历史上限',
      projectPath: workspaceDir,
      maxRuns: 101,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
    });
    assert.equal(over100.error?.code, -32602);

    // 核实所有被拒新建请求均未落库（零副作用）
    for (const reqId of ['req-brand-new-case-open-65', 'req-brand-new-sw-65']) {
      const q = await callMcpToolRaw(mcp, 20, 'overseer_query', { view: 'request', requestId: reqId });
      assert.equal(q.result?.isError, true);
      assert.equal(q.result?.structuredContent.error?.['code'], ERROR_CODES.NOT_FOUND);
    }

    // 4. 边界值 maxRuns=64 合法新建协作房间正常受理，同号重放一致返回 replayed:true，改传 maxRuns 报 REQUEST_CONFLICT
    const ok64 = await callMcpToolRaw(mcp, 14, 'overseer_case', {
      action: 'open',
      requestId: 'req-ok-64',
      brief: '边界64正常受理',
      projectPath: workspaceDir,
      maxRuns: 64,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
    });
    assert.equal(ok64.error, undefined);
    assert.equal(ok64.result?.structuredContent.ok, true);
    assert.equal(ok64.result?.structuredContent.data?.['replayed'], false);

    const replay64 = await callMcpToolRaw(mcp, 15, 'overseer_case', {
      action: 'open',
      requestId: 'req-ok-64',
      brief: '边界64正常受理',
      projectPath: workspaceDir,
      maxRuns: 64,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
    });
    assert.equal(replay64.result?.structuredContent.ok, true);
    assert.equal(replay64.result?.structuredContent.data?.['replayed'], true);

    const conflict63 = await callMcpToolRaw(mcp, 16, 'overseer_case', {
      action: 'open',
      requestId: 'req-ok-64',
      brief: '边界64正常受理',
      projectPath: workspaceDir,
      maxRuns: 63,
      members: [{ id: 'a1', adapter: 'agy-acp' }],
    });
    assert.equal(conflict63.result?.isError, true);
    assert.equal(conflict63.result?.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
