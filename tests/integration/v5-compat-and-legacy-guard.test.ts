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
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import {
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  decodeLocalPathOrFileUri,
  drainLegacySidecar,
} from '@ovsr/platform';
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
import { createIsolatedOfflineEnv } from '../support/test-env.ts';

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

test('v5.0.0 规范 10 工具 Schema 完整非空，且兼容 prompt / projectPath / projection 校验边界', () => {
  assert.equal(OVERSEER_VERSION, '5.3.0');
  const defs = buildCanonicalToolDefinitions('release');
  assert.equal(defs.length, 10);

  const byName = new Map(defs.map((d) => [d.name, d]));
  const dispatchDef = byName.get('overseer_dispatch')!;
  assert.ok(dispatchDef.inputSchema.properties?.['brief']);
  assert.ok(dispatchDef.inputSchema.properties?.['prompt']);
  assert.equal(dispatchDef.inputSchema.additionalProperties, false);

  const queryDef = byName.get('overseer_query')!;
  assert.ok(queryDef.inputSchema.properties?.['projectPath']);
  assert.ok(queryDef.inputSchema.properties?.['projection']);
  assert.ok(queryDef.inputSchema.properties?.['detail']);
  assert.equal(queryDef.inputSchema.additionalProperties, false);

  const caseDef = byName.get('overseer_case')!;
  assert.equal(caseDef.inputSchema.oneOf?.length, 5);

  const stopDef = byName.get('overseer_stop')!;
  assert.ok(stopDef.inputSchema.properties?.['runId']);
  assert.ok(stopDef.inputSchema.properties?.['caseId']);

  const waitDef = byName.get('overseer_wait')!;
  assert.ok(waitDef.inputSchema.properties?.['targets']);
  assert.ok(waitDef.inputSchema.properties?.['requestIds']);

  const swDef = byName.get('overseer_submit_wait')!;
  assert.equal(swDef.inputSchema.oneOf?.length, 6);

  // dispatch / submit_wait prompt 兼容与冲突拦截
  const dNorm = validateDispatchInput({ prompt: 'inspect repo', requestId: 'req-p1' });
  assert.equal(dNorm['brief'], 'inspect repo');
  assert.equal('prompt' in dNorm, false);

  const dSame = validateDispatchInput({ brief: 'same', prompt: ' same ', requestId: 'req-p2' });
  assert.equal(dSame['brief'], 'same');

  assert.throws(
    () => validateDispatchInput({ brief: 'a', prompt: 'b', requestId: 'req-p3' }),
    InvalidParamsError,
  );
  assert.throws(() => validateDispatchInput({ requestId: 'req-p4' }), InvalidParamsError);

  const swNorm = validateSubmitWaitInput({
    prompt: 'submit via prompt',
    requestId: 'req-sw-p1',
    projectPath: '/tmp/a',
  });
  assert.equal(swNorm.op, 'dispatch');
  assert.equal(swNorm.payload['brief'], 'submit via prompt');

  // query projection / projectPath 兼容与冲突拦截
  const qNorm = validateQueryInput({
    view: 'list',
    projectPath: '/tmp/a',
    projection: 'full',
  });
  assert.equal(qNorm['detail'], 'full');
  assert.equal(qNorm['projectPath'], '/tmp/a');
  assert.equal('projection' in qNorm, false);

  assert.throws(
    () => validateQueryInput({ view: 'list', detail: 'compact', projection: 'full' }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateQueryInput({ view: 'list', projectPath: '/tmp/a', projectId: 'proj-1' }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateQueryInput({ view: 'status', runId: 'r1', projectPath: '/tmp/a' }),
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
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    pluginDataDir: dataDir,
    env,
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

    // 1. 使用 v4.3.0 风格 prompt + file:// URI projectPath 派发到 repoA
    const dA = await callTool(1, 'overseer_dispatch', {
      requestId: 'req-v5-alpha',
      adapter: 'agy-acp',
      purpose: 'consult',
      prompt: 'alpha task via prompt',
      projectPath: pathToFileURL(repoA).href,
    });
    assert.equal(dA.ok, true, JSON.stringify(dA));
    const alphaCaseId = dA.data.caseId as string;

    // 2. 同 requestId 改用 brief + 本地路径重放 -> 幂等命中
    const dAReplay = await callTool(2, 'overseer_dispatch', {
      requestId: 'req-v5-alpha',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'alpha task via prompt',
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
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    pluginDataDir: dataDir,
    env,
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
    assert.equal(started.runtime.version, '5.3.0');
  } finally {
    await started.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
