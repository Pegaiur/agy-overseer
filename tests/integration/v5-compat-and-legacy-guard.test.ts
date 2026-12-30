// tests/integration/v5-compat-and-legacy-guard.test.ts — v5.0.0 MCP Schema/入参兼容（prompt/projectPath/projection/file://）与现役 v4.3.0 旧版 Sidecar 共存守卫回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  QUERY_PROJECTION_VIEWS,
  QUERY_VIEW_ALLOWED_KEYS,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import {
  assertIsolatedNextDataDir,
  decodeLocalPathOrFileUri,
  drainLegacySidecar,
  probeWorkspace,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import type { SqliteDatabaseLike } from '../../packages/store/src/db-types.ts';
import { queryProjectsView } from '../../packages/store/src/queries-projects.ts';
import {
  DriverRegistry,
  type DriverAdapter,
  type DriverRunHandle,
} from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar/entry';
import {
  InvalidParamsError,
  SidecarLauncher,
  createMcpServer,
  validateDispatchInput,
  validateQueryInput,
  validateSubmitWaitInput,
} from '@ovsr/mcp';
import { createIsolatedOfflineEnv, createIsolatedRuntimeLayout } from '../support/test-env.ts';

function makeStubDriverRegistry(): DriverRegistry {
  const reg = new DriverRegistry();
  const stub: DriverAdapter = {
    id: 'agy-acp',
    label: 'Stub AGY ACP',
    transport: 'fake',
    implemented: true,
    capabilities: {
      stop: 'protocol',
      supportsImages: true,
      supportsWorktree: true,
      resumeSession: true,
      inlinePeer: true,
    },
    probe: async () => ({ available: true, warnings: [] }),
    start: async (ctx): Promise<DriverRunHandle> => {
      await ctx.hooks?.onBeforeSend?.();
      await ctx.hooks?.onStarted?.({ activityText: 'running' });
      const outcome = {
        status: 'completed' as const,
        reportText: `stub-ok:${ctx.brief}`,
        summary: `stub-ok:${ctx.brief}`,
      };
      return {
        runId: ctx.runId,
        capabilities: { stop: 'protocol' },
        endTurnReceived: true,
        wait: async () => outcome,
        stop: async () => ({
          requested: true,
          protocolStop: true,
          forced: false,
          killExit: null,
          exitSeen: true,
          closeSeen: true,
          residualRisk: null,
        }),
      };
    },
  };
  reg.registerAdapter(stub);
  return reg;
}

function startMockLegacySidecarServer(options: {
  readonly instanceId: string;
  readonly version: string;
  readonly activeRuns: number;
  readonly rejectReload?: boolean;
}): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const pathname = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && pathname === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            ipcMajor: 4,
            version: options.version,
            instanceId: options.instanceId,
            activeRuns: options.activeRuns,
            activeCases: options.activeRuns > 0 ? 1 : 0,
            waitingCases: 0,
            ready: true,
            draining: false,
          }),
        );
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/admin/reload') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          if (body['ifInstanceId'] !== options.instanceId || options.rejectReload) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: { code: 'BUSY', message: 'mock busy' } }));
            return;
          }
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, draining: true, instanceId: options.instanceId }));
          setImmediate(() => {
            server.close();
            server.closeAllConnections?.();
          });
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

test('V6 规范 10 工具 Schema 完整非空，拒收废弃 prompt 别名且保留 projectPath / projection 校验边界', () => {
  assert.equal(OVERSEER_VERSION, '6.0.0');
  const defs = buildCanonicalToolDefinitions('release');
  assert.equal(defs.length, 10);

  const byName = new Map(defs.map((d) => [d.name, d]));
  const dispatchDef = byName.get('overseer_dispatch')!;
  assert.equal(dispatchDef.inputSchema.oneOf?.length, 4);
  const dispatchCreateBranch = (dispatchDef.inputSchema.oneOf ?? []).find((b) => {
    const props = (b['properties'] ?? {}) as Record<string, unknown>;
    const req = (b['required'] ?? []) as readonly string[];
    return !('action' in props) && !req.includes('workerId');
  });
  assert.ok(dispatchCreateBranch, 'overseer_dispatch 必须包含新建分支');
  const dispatchCreateProps = (dispatchCreateBranch['properties'] ?? {}) as Record<string, unknown>;
  assert.ok(dispatchCreateProps['brief']);
  assert.equal(dispatchCreateProps['prompt'], undefined);
  assert.equal(dispatchCreateBranch['additionalProperties'], false);

  const queryDef = byName.get('overseer_query')!;
  assert.ok(queryDef.inputSchema.properties?.['projectPath']);
  assert.ok(queryDef.inputSchema.properties?.['projection']);
  assert.ok(queryDef.inputSchema.properties?.['detail']);
  assert.ok(String(queryDef.inputSchema.properties?.['projection']?.['description'] ?? '').includes('projects'));
  assert.equal(queryDef.inputSchema.additionalProperties, false);
  assert.ok(QUERY_PROJECTION_VIEWS.has('projects'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('detail'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('projection'));

  const caseDef = byName.get('overseer_case')!;
  assert.equal(caseDef.inputSchema.oneOf?.length, 3);
  const closeBranch = caseDef.inputSchema.oneOf?.find(
    (b) => (b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const'] === 'close',
  );
  const stepBranch = caseDef.inputSchema.oneOf?.find(
    (b) => (b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const'] === 'step',
  );
  const closeReasonDesc = String(
    (closeBranch?.['properties'] as Record<string, Record<string, unknown>> | undefined)?.['reason']?.['description'] ?? '',
  );
  const closeSummaryDesc = String(
    (closeBranch?.['properties'] as Record<string, Record<string, unknown>> | undefined)?.['summary']?.['description'] ?? '',
  );
  const stepReasonDesc = String(
    (stepBranch?.['properties'] as Record<string, Record<string, unknown>> | undefined)?.['reason']?.['description'] ?? '',
  );
  assert.ok(closeReasonDesc.includes('manual_close') && closeReasonDesc.includes('summary'));
  assert.ok(closeSummaryDesc.includes('自然语言'));
  assert.ok(stepReasonDesc.includes('message'));

  const stopDef = byName.get('overseer_stop')!;
  assert.ok(stopDef.inputSchema.properties?.['runId']);
  assert.ok(stopDef.inputSchema.properties?.['workerId']);
  assert.ok(stopDef.inputSchema.properties?.['caseId']);

  const waitDef = byName.get('overseer_wait')!;
  assert.ok(waitDef.inputSchema.properties?.['targets']);
  assert.ok(waitDef.inputSchema.properties?.['requestIds']);

  const swDef = byName.get('overseer_submit_wait')!;
  const swBranches = (swDef.inputSchema.oneOf ?? []) as readonly Record<string, unknown>[];
  assert.equal(swBranches.length, 4);
  assert.ok(swBranches.some((b) => !(b['properties'] as Record<string, unknown> | undefined)?.['action'] && !((b['required'] as readonly string[] | undefined) ?? []).includes('workerId')));
  assert.ok(swBranches.some((b) => !(b['properties'] as Record<string, unknown> | undefined)?.['action'] && ((b['required'] as readonly string[] | undefined) ?? []).includes('workerId')));
  assert.ok(swBranches.some((b) => ((b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const']) === 'open'));
  assert.ok(swBranches.some((b) => ((b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const']) === 'step'));

  const sampleProjectPath = process.platform === 'win32' ? 'C:\\tmp\\a' : '/tmp/a';

  // V6 单轨显式拒收废弃 prompt 别名，仅接受 brief
  assert.throws(
    () => validateDispatchInput({ prompt: 'inspect repo', requestId: 'req-p1' }),
    InvalidParamsError,
  );
  assert.throws(() => validateDispatchInput({ requestId: 'req-p4' }), InvalidParamsError);
  assert.throws(
    () =>
      validateSubmitWaitInput({
        prompt: 'submit via prompt',
        requestId: 'req-sw-p1',
        projectPath: sampleProjectPath,
      }),
    InvalidParamsError,
  );

  const swNorm = validateSubmitWaitInput({
    brief: 'submit via brief',
    requestId: 'req-sw-p1',
    projectPath: sampleProjectPath,
  });
  assert.equal(swNorm.op, 'dispatch');
  assert.equal(swNorm.payload['brief'], 'submit via brief');

  // query projection / projectPath 兼容与冲突拦截（含 projects 紧凑投影）
  const qNorm = validateQueryInput({
    view: 'list',
    projectPath: sampleProjectPath,
    projection: 'full',
  });
  assert.equal(qNorm['detail'], 'full');
  assert.equal(qNorm['projectPath'], sampleProjectPath);
  assert.equal('projection' in qNorm, false);

  const qProjCompact = validateQueryInput({
    view: 'projects',
    projection: 'compact',
    includeWorkers: true,
  });
  assert.equal(qProjCompact['detail'], 'compact');
  assert.equal('projection' in qProjCompact, false);

  const qProjSame = validateQueryInput({
    view: 'projects',
    detail: 'compact',
    projection: 'compact',
  });
  assert.equal(qProjSame['detail'], 'compact');

  assert.throws(
    () => validateQueryInput({ view: 'projects', detail: 'compact', projection: 'full' }),
    (err: unknown) =>
      err instanceof InvalidParamsError && err.details?.['reason'] === 'conflicting_projection_detail',
  );
  assert.throws(
    () => validateQueryInput({ view: 'list', detail: 'compact', projection: 'full' }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateQueryInput({ view: 'list', projectPath: sampleProjectPath, projectId: 'proj-1' }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateQueryInput({ view: 'status', runId: 'r1', projectPath: sampleProjectPath }),
    InvalidParamsError,
  );

  // file:// URI 校验与现役 plugin_data 隔离守卫
  const sampleDir = os.tmpdir();
  assert.equal(path.resolve(decodeLocalPathOrFileUri(pathToFileURL(sampleDir).href)), path.resolve(sampleDir));
  assert.throws(() => decodeLocalPathOrFileUri('file://not-a-valid-uri/%ZZ'), ContractError);

  const fakeHome = path.join(os.tmpdir(), 'ovsr-fake-home-v5');
  assert.throws(
    () =>
      assertIsolatedNextDataDir(
        path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
        fakeHome,
      ),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
  );
});

test('端到端 Sidecar + MCP：prompt / file:// projectPath / projection 贯通与跨项目精准筛选', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v5-compat-e2e-'));
  const dataDir = path.join(tmpRoot, 'data');
  const repoA = path.join(tmpRoot, 'repo-alpha');
  const repoB = path.join(tmpRoot, 'repo-beta');
  const repoCold = path.join(tmpRoot, 'repo-cold');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(repoCold, { recursive: true });

  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });
  const env = iso.env;
  const layout = createIsolatedRuntimeLayout(iso, {
    profile: 'next',
    mode: 'dev',
    pluginDataDir: dataDir,
  });

  const sidecar = await startSidecar({
    layout,
    env,
    driverRegistry: makeStubDriverRegistry(),
  });

  try {
    const mcp = createMcpServer({ layout, env });
    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.ok(resp && resp.result);
      return (resp.result as { structuredContent: { ok: boolean; data?: any; error?: any } })
        .structuredContent;
    };

    // 1. 使用 brief + file:// URI projectPath 派发到 repoA
    const dA = await callTool(1, 'overseer_dispatch', {
      requestId: 'req-v5-alpha',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'alpha task via brief',
      projectPath: pathToFileURL(repoA).href,
    });
    assert.equal(dA.ok, true, JSON.stringify(dA));
    const alphaCaseId = dA.data.caseId as string;

    // 2. 同 requestId 改用本地路径重放 -> 幂等命中
    const dAReplay = await callTool(2, 'overseer_dispatch', {
      requestId: 'req-v5-alpha',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'alpha task via brief',
      projectPath: repoA,
    });
    assert.equal(dAReplay.ok, true);
    assert.equal(dAReplay.data.replayed, true);
    assert.equal(dAReplay.data.caseId, alphaCaseId);

    // 3. 派发第二任务到 repoB
    const dB = await callTool(3, 'overseer_dispatch', {
      requestId: 'req-v5-beta',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'beta task',
      projectPath: repoB,
    });
    assert.equal(dB.ok, true);
    const betaCaseId = dB.data.caseId as string;

    // 等待两单落盘结束
    const w = await callTool(4, 'overseer_wait', {
      targets: [
        { kind: 'case', caseId: alphaCaseId },
        { kind: 'case', caseId: betaCaseId },
      ],
      mode: 'all',
      timeoutSec: 10,
    });
    assert.equal(w.ok, true);

    // 4. overseer_query(projects) + projectPath（含 file:// 与未记录冷目录）
    const projA = await callTool(5, 'overseer_query', {
      view: 'projects',
      projectPath: pathToFileURL(repoA).href,
      includeActivity: true,
      includeWorkers: true,
    });
    assert.equal(projA.ok, true, JSON.stringify(projA));
    assert.equal(projA.data.projects.length, 1);
    assert.equal(projA.data.activeRuns, 0);
    assert.ok(Array.isArray(projA.data.workers));
    assert.ok(typeof projA.data.focusPath === 'string');

    const projCold = await callTool(6, 'overseer_query', {
      view: 'projects',
      projectPath: repoCold,
      includeActivity: true,
      includeWorkers: true,
    });
    assert.equal(projCold.ok, true);
    assert.equal(projCold.data.projects.length, 0);
    assert.equal(projCold.data.workspaces.length, 0);
    assert.ok(Array.isArray(projCold.data.workers));

    // 4b. projects 紧凑投影（无筛选 / 筛选 / 冷目录 / 双参冲突）
    const projCompactAll = await callTool(601, 'overseer_query', {
      view: 'projects',
      projection: 'compact',
      includeWorkers: true,
    });
    assert.equal(projCompactAll.ok, true, JSON.stringify(projCompactAll));
    assert.equal(projCompactAll.data.projects.length, 2);
    assert.equal('workspaces' in projCompactAll.data, false, 'projects(compact) 必须省略 workspaces 键');
    assert.equal('workspaceSummary' in projCompactAll.data, false, 'projects(compact) 严禁新增 workspaceSummary');
    assert.equal('callerConversationId' in projCompactAll.data, true);
    assert.ok(Array.isArray(projCompactAll.data.workers));

    const projCompactA = await callTool(602, 'overseer_query', {
      view: 'projects',
      projectPath: pathToFileURL(repoA).href,
      projection: 'compact',
      includeActivity: true,
      includeWorkers: true,
    });
    assert.equal(projCompactA.ok, true, JSON.stringify(projCompactA));
    assert.equal('workspaces' in projCompactA.data, false);
    assert.deepEqual(projCompactA.data.projects, projA.data.projects);
    assert.equal(projCompactA.data.focusPath, projA.data.focusPath);
    assert.equal(projCompactA.data.activeRuns, projA.data.activeRuns);
    assert.equal(projCompactA.data.worktreeCount, projA.data.worktreeCount);

    const projCompactCold = await callTool(603, 'overseer_query', {
      view: 'projects',
      projectPath: repoCold,
      detail: 'compact',
      includeWorkers: true,
    });
    assert.equal(projCompactCold.ok, true);
    assert.equal(projCompactCold.data.projects.length, 0);
    assert.equal('workspaces' in projCompactCold.data, false);
    assert.ok(Array.isArray(projCompactCold.data.workers));

    const projConflictResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 604,
      method: 'tools/call',
      params: {
        name: 'overseer_query',
        arguments: { view: 'projects', detail: 'compact', projection: 'full' },
      },
    });
    assert.ok(projConflictResp?.error && projConflictResp.error.code === -32602);

    // 5. overseer_query(list / case_list / case_detail) + projectPath + projection
    const listA = await callTool(7, 'overseer_query', {
      view: 'list',
      projectPath: repoA,
      projection: 'full',
      limit: 10,
    });
    assert.equal(listA.ok, true);
    assert.equal(listA.data.runs.length, 1);
    assert.equal(listA.data.runs[0].caseId, alphaCaseId);

    const caseListB = await callTool(8, 'overseer_query', {
      view: 'case_list',
      projectPath: pathToFileURL(repoB).href,
      projection: 'compact',
      limit: 10,
    });
    assert.equal(caseListB.ok, true);
    assert.equal(caseListB.data.cases.length, 1);
    assert.equal(caseListB.data.cases[0].caseId, betaCaseId);

    const caseDetailA = await callTool(9, 'overseer_query', {
      view: 'case_detail',
      caseId: alphaCaseId,
      projection: 'compact',
    });
    assert.equal(caseDetailA.ok, true);
    assert.equal(caseDetailA.data.caseId, alphaCaseId);
  } finally {
    await sidecar.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('现役 v4.3.0 旧版 Sidecar 共存守卫：活跃 sidecar-ipc.json 与 sidecar-lock.sqlite 均 Fail-Closed 阻断，陈旧残留放行，且支持显式 drain', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v5-legacy-guard-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });
  const env = iso.env;
  const layout = createIsolatedRuntimeLayout(iso, {
    profile: 'next',
    mode: 'dev',
    pluginDataDir: dataDir,
  });

  // 1. 活跃 sidecar-ipc.json（模拟 v4.3.0 Sidecar 在线）：SidecarLauncher 与 startSidecar 均立即 Fail-Closed
  const busyLegacy = await startMockLegacySidecarServer({
    instanceId: 'legacy-v43-busy',
    version: '4.3.0',
    activeRuns: 1,
  });
  const ipcJsonPath = path.join(dataDir, 'sidecar-ipc.json');
  fs.writeFileSync(
    ipcJsonPath,
    JSON.stringify({
      ipcMajor: 4,
      version: '4.3.0',
      instanceId: 'legacy-v43-busy',
      port: busyLegacy.port,
    }),
    'utf8',
  );

  try {
    let spawnCalled = false;
    const launcher = new SidecarLauncher({
      layout,
      startTimeoutMs: 5_000,
      spawnSidecar: () => {
        spawnCalled = true;
      },
    });
    const t0 = Date.now();
    await assert.rejects(
      () => launcher.ensureSidecar(),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'legacy_sidecar_active',
    );
    assert.equal(spawnCalled, false, '命中旧版在线 Sidecar 时严禁拉起新版子进程');
    assert.ok(Date.now() - t0 < 2_500, 'SidecarLauncher 必须快速失败而非等待超时');

    await assert.rejects(
      () => startSidecar({ layout, env, driverRegistry: makeStubDriverRegistry() }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'legacy_sidecar_active',
    );
    assert.equal(fs.existsSync(layout.dbPath), false, '被旧版 Sidecar 阻断时严禁创建或打开账本库');

    // 有在途 Run 时显式 drainLegacySidecar 拒绝停旧
    await assert.rejects(
      () => drainLegacySidecar(dataDir, { timeoutMs: 2_000 }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'legacy_sidecar_busy',
    );
  } finally {
    await busyLegacy.close();
  }

  // 2. 空闲旧版 Sidecar：显式 drainLegacySidecar 成功排空停稳
  const idleLegacy = await startMockLegacySidecarServer({
    instanceId: 'legacy-v43-idle',
    version: '4.3.0',
    activeRuns: 0,
  });
  fs.writeFileSync(
    ipcJsonPath,
    JSON.stringify({
      ipcMajor: 4,
      version: '4.3.0',
      instanceId: 'legacy-v43-idle',
      port: idleLegacy.port,
    }),
    'utf8',
  );
  try {
    const drained = await drainLegacySidecar(dataDir, { timeoutMs: 3_000 });
    assert.equal(drained.hadLegacy, true);
    assert.equal(drained.drained, true);
    assert.equal(drained.instanceId, 'legacy-v43-idle');
    assert.equal(drained.version, '4.3.0');
  } finally {
    await idleLegacy.close();
  }

  // 3. 活跃 sidecar-lock.sqlite 排他写事务（即使无 sidecar-ipc.json）：startSidecar Fail-Closed 阻断
  fs.rmSync(ipcJsonPath, { force: true });
  const sqliteMod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
  };
  const legacyLockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const holderDb = new sqliteMod.DatabaseSync(legacyLockPath);
  try {
    holderDb.exec('BEGIN IMMEDIATE;');
    holderDb.exec('CREATE TABLE IF NOT EXISTS lock_holder (id INTEGER PRIMARY KEY);');

    await assert.rejects(
      () => startSidecar({ layout, env, driverRegistry: makeStubDriverRegistry() }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'legacy_sidecar_lock_active',
    );
    assert.equal(fs.existsSync(layout.dbPath), false, '命中旧版 SQLite 排他锁时严禁打开账本库');

    holderDb.exec('ROLLBACK;');
  } finally {
    holderDb.close();
  }

  // 4. 旧版已停稳（残留陈旧 sidecar-lock.sqlite 与失效 sidecar-ipc.json）：新版 Sidecar 正常启动零误报
  fs.writeFileSync(
    ipcJsonPath,
    JSON.stringify({
      ipcMajor: 4,
      version: '4.3.0',
      instanceId: 'stale-dead-instance',
      port: 1,
    }),
    'utf8',
  );
  const started = await startSidecar({
    layout,
    env,
    driverRegistry: makeStubDriverRegistry(),
  });
  try {
    assert.equal(started.reused, false);
    assert.equal(started.runtime.version, '6.0.0');
  } finally {
    await started.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('projects 轻量投影存储层契约：无筛选跳过 workspaces 扫描、SQL worktree 计数与 projectPath/projectId 筛选一致性', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-projects-compact-store-'));
  const dbPath = path.join(tmpRoot, 'overseer-v4.sqlite');
  const repoA = path.join(tmpRoot, 'repo-a');
  const repoB = path.join(tmpRoot, 'repo-b');
  const wtA1 = path.join(tmpRoot, 'wt-a-1');
  const wtA2 = path.join(tmpRoot, 'wt-a-2');
  const wtB1 = path.join(tmpRoot, 'wt-b-1');
  for (const dir of [repoA, repoB, wtA1, wtA2, wtB1]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const store = await openStore(dbPath);
  const sqliteMod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (p: string) => SqliteDatabaseLike & { close(): void };
  };
  let rawDb: (SqliteDatabaseLike & { close(): void }) | null = null;

  try {
    const wsA = await probeWorkspace(repoA);
    const wsB = await probeWorkspace(repoB);
    store.startCase({
      requestId: 'req-proj-a',
      projectId: 'proj-alpha',
      projectRoot: repoA,
      frozenCwd: repoA,
      workspace: wsA,
      title: 'alpha',
      canonicalIntent: 'alpha-intent',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      brief: 'alpha',
      instanceId: 'sc-proj',
      runId: 'run-proj-a',
    });
    store.startCase({
      requestId: 'req-proj-b',
      projectId: 'proj-beta',
      projectRoot: repoB,
      frozenCwd: repoB,
      workspace: wsB,
      title: 'beta',
      canonicalIntent: 'beta-intent',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      brief: 'beta',
      instanceId: 'sc-proj',
      runId: 'run-proj-b',
    });

    rawDb = new sqliteMod.DatabaseSync(dbPath);
    const insertWs = rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, lifecycle_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'worktree', ?, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    );
    insertWs.run('ws-wt-a1', `wt:${wtA1}`, wtA1, `local:${repoA}`, JSON.stringify({ sourceCheckoutRoot: repoA, worktreeCwd: wtA1 }));
    insertWs.run('ws-wt-a2', `wt:${wtA2}`, wtA2, `local:${repoA}`, JSON.stringify({ sourceCheckoutRoot: repoA, worktreeCwd: wtA2 }));
    insertWs.run('ws-wt-b1', `wt:${wtB1}`, wtB1, `local:${repoB}`, JSON.stringify({ sourceCheckoutRoot: repoB, worktreeCwd: wtB1 }));

    const preparedSqls: string[] = [];
    const spyDb: SqliteDatabaseLike = {
      exec: (sql) => rawDb!.exec(sql),
      prepare: (sql) => {
        preparedSqls.push(sql);
        return rawDb!.prepare(sql);
      },
      close: () => rawDb!.close(),
    };

    // 1. 无筛选无 includeActivity 的 compact：完全跳过 workspaces 表查询且省略 workspaces 键
    preparedSqls.length = 0;
    const compactIdle = queryProjectsView(spyDb, { detail: 'compact' });
    assert.equal(compactIdle.projects.length, 2);
    assert.equal('workspaces' in compactIdle, false);
    assert.equal(
      preparedSqls.some((sql) => /\bFROM\s+workspaces\b/i.test(sql)),
      false,
      '无筛选无 includeActivity 时必须完全跳过 workspaces 表读取',
    );

    // 2. 无筛选有 includeActivity 的 compact：仅走 SQL COUNT(*) WHERE kind = 'worktree'，不扫全表
    preparedSqls.length = 0;
    const compactAct = queryProjectsView(spyDb, { detail: 'compact', includeActivity: true });
    const compactActSqls = [...preparedSqls];
    const fullAct = queryProjectsView(spyDb, { detail: 'full', includeActivity: true });
    assert.equal('workspaces' in compactAct, false);
    assert.equal(fullAct.workspaces?.length, 5);
    assert.equal(compactAct.worktreeCount, 3);
    assert.equal(compactAct.worktreeCount, fullAct.worktreeCount);
    assert.deepEqual(compactAct.worktreeBuffer, fullAct.worktreeBuffer);
    assert.equal(compactAct.activeRuns, fullAct.activeRuns);
    assert.ok(
      compactActSqls.some((sql) => /SELECT\s+COUNT\(\*\).*FROM\s+workspaces\s+WHERE\s+kind\s*=\s*'worktree'/i.test(sql)),
      '无筛选有 includeActivity 时应走 SQL COUNT(*) WHERE kind = worktree',
    );
    assert.equal(
      compactActSqls.some((sql) => /SELECT\s+\*\s+FROM\s+workspaces/i.test(sql)),
      false,
      '无筛选有 includeActivity 的 compact 不应执行 SELECT * FROM workspaces',
    );

    // 3. projectPath（含主仓与 worktree 路径）与 projectId 筛选：compact 与 full 计数 100% 一致
    for (const filter of [
      { projectPath: repoA },
      { projectPath: wtA1 },
      { projectId: 'proj-alpha' },
      { projectId: 'proj-beta' },
      { projectId: 'proj-nonexistent' },
    ] as const) {
      const c = queryProjectsView(spyDb, { ...filter, detail: 'compact', includeActivity: true });
      const f = queryProjectsView(spyDb, { ...filter, detail: 'full', includeActivity: true });
      assert.equal('workspaces' in c, false);
      assert.deepEqual(c.projects, f.projects, `筛选 ${JSON.stringify(filter)} projects 必须与 full 一致`);
      assert.equal(c.worktreeCount, f.worktreeCount, `筛选 ${JSON.stringify(filter)} worktreeCount 必须与 full 一致`);
      assert.equal(c.activeCases, f.activeCases);
      assert.equal(c.activeRuns, f.activeRuns);
      assert.equal(c.focusPath, f.focusPath);
    }
    assert.equal(
      queryProjectsView(spyDb, { projectId: 'proj-alpha', detail: 'compact', includeActivity: true }).worktreeCount,
      2,
    );
    assert.equal(
      queryProjectsView(spyDb, { projectId: 'proj-beta', detail: 'compact', includeActivity: true }).worktreeCount,
      1,
    );
  } finally {
    rawDb?.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
