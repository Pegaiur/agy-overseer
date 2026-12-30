// tests/integration/gate1-sidecar-mcp.test.ts — Gate 1 端到端集成测试（写锁 BUSY、跨端幂等、两事务 stop、HTTP 安全与原子排空、MCP 全链路）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { IpcClient, createRuntimeLayout } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { SidecarLauncher, createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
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

test('Gate 1 接缝 1/2/3：同检出双写 BUSY、跨端 requestId 幂等重放与冲突、两事务 stop 与全量查询/wait', async () => {
  const dir = makeTempDir('ovsr-gate1-int-');
  const workspaceDir = path.join(dir, 'project');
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
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 30 });

    // 1. 首次写派发（implement -> write，keep:true 验证 stop 后显式 close/retire）
    const d1 = await callMcpTool(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-write-1',
      adapter: 'fake',
      purpose: 'implement',
      keep: true,
      brief: 'edit file A',
      projectPath: workspaceDir,
    });
    assert.equal(d1.structuredContent.ok, true);
    const data1 = d1.structuredContent.data as {
      caseId: string;
      runId: string;
      waitId: string;
      replayed: boolean;
    };
    assert.equal(data1.replayed, false);
    assert.equal(fakeDriver.startedRuns.length, 1);

    // 2. 跨端相同 requestId + 相同意图幂等重放：仅启动一次驱动
    const d1Replay = await callMcpTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-write-1',
      adapter: 'fake',
      purpose: 'implement',
      keep: true,
      brief: 'edit file A',
      projectPath: workspaceDir,
      title: 'different display title ignored',
    });
    assert.equal(d1Replay.structuredContent.ok, true);
    const replayData = d1Replay.structuredContent.data as { runId: string; replayed: boolean };
    assert.equal(replayData.runId, data1.runId);
    assert.equal(replayData.replayed, true);
    assert.equal(fakeDriver.startedRuns.length, 1, '幂等重放严禁二次启动驱动');

    // 3. 相同 requestId 换意图或换 keep -> REQUEST_CONFLICT（14 字段错误包装）
    const d1Conflict = await callMcpTool(mcp, 3, 'overseer_dispatch', {
      requestId: 'req-write-1',
      adapter: 'fake',
      purpose: 'implement',
      keep: true,
      brief: 'changed brief intent',
      projectPath: workspaceDir,
    });
    assert.equal(d1Conflict.isError, true);
    assert.equal(d1Conflict.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);

    const d1KeepConflict = await callMcpTool(mcp, 301, 'overseer_dispatch', {
      requestId: 'req-write-1',
      adapter: 'fake',
      purpose: 'implement',
      brief: 'edit file A',
      keep: false,
      projectPath: workspaceDir,
    });
    assert.equal(d1KeepConflict.isError, true);
    assert.equal(d1KeepConflict.structuredContent.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);

    // 4. 同检出第二路并发写 -> BUSY（绝不静默建 worktree）
    const d2Busy = await callMcpTool(mcp, 4, 'overseer_dispatch', {
      requestId: 'req-write-2',
      adapter: 'fake',
      purpose: 'implement',
      brief: 'second concurrent write',
      projectPath: workspaceDir,
    });
    assert.equal(d2Busy.isError, true);
    assert.equal(d2Busy.structuredContent.error?.['code'], ERROR_CODES.BUSY);
    assert.equal(d2Busy.structuredContent.error?.['next'], 'wait');
    assert.deepEqual(d2Busy.structuredContent.error?.['conflictingRunIds'], [data1.runId]);
    assert.deepEqual(d2Busy.structuredContent.error?.['conflictingCaseIds'], [data1.caseId]);
    assert.equal(fs.existsSync(layout.worktreesDir), false, '同检出双写冲突严禁静默建 worktree');

    // 5. 同检出只读 consult 可并存放行
    fakeDriver.enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'read ok', reportText: 'read report', endTurnReceived: true },
    });
    const dRead = await callMcpTool(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-read-1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'read only review',
      projectPath: workspaceDir,
    });
    assert.equal(dRead.structuredContent.ok, true);
    const readData = dRead.structuredContent.data as { runId: string; caseId: string; waitId: string };

    // 6. overseer_wait 实时等待只读任务经 .done 信号收敛为 settled
    const waitRead = await callMcpTool(mcp, 6, 'overseer_wait', {
      targets: [{ kind: 'case', caseId: readData.caseId, waitId: readData.waitId }],
      mode: 'all',
      timeoutSec: 5,
    });
    assert.equal(waitRead.structuredContent.ok, true);
    const waitData = waitRead.structuredContent.data as {
      timedOut: boolean;
      items: Array<{ state: string; exit?: { class: string } }>;
    };
    assert.equal(waitData.timedOut, false);
    assert.equal(waitData.items[0]?.state, 'settled');
    assert.equal(waitData.items[0]?.exit?.class, 'converged');

    // 7. 两事务 stop 预占定稿 + 重放返回原回执
    const stop1 = await callMcpTool(mcp, 7, 'overseer_stop', {
      requestId: 'req-stop-1',
      caseId: data1.caseId,
      reason: 'user_cancelled',
    });
    assert.equal(stop1.structuredContent.ok, true);
    const stop1Data = stop1.structuredContent.data as { stoppedRunIds: string[]; revision: number };
    assert.deepEqual(stop1Data.stoppedRunIds, [data1.runId]);

    const stop1Replay = await callMcpTool(mcp, 8, 'overseer_stop', {
      requestId: 'req-stop-1',
      caseId: data1.caseId,
    });
    assert.deepEqual(stop1Replay.structuredContent.data, stop1.structuredContent.data);

    // 8. 覆盖 9 个 query 视图（含 workers）+ case(close)
    for (const [idx, args] of [
      { view: 'request', requestId: 'req-write-1' },
      { view: 'status', runId: data1.runId },
      { view: 'case_status', caseId: data1.caseId },
      { view: 'detail', runId: data1.runId },
      { view: 'case_detail', caseId: data1.caseId },
      { view: 'list', limit: 10 },
      { view: 'case_list', limit: 10 },
      { view: 'projects' },
      { view: 'workers' },
    ].entries()) {
      const q = await callMcpTool(mcp, 20 + idx, 'overseer_query', args);
      assert.equal(q.structuredContent.ok, true, `query(${String(args.view)}) 应成功`);
    }

    const retireRes = await callMcpTool(mcp, 40, 'overseer_dispatch', {
      action: 'retire',
      requestId: 'req-retire-1',
      workerId: data1.caseId,
      reason: 'done_by_human',
    });
    assert.equal(retireRes.structuredContent.ok, true);
    assert.equal((retireRes.structuredContent.data as { state: string }).state, 'closed');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 1 接缝 6：HTTP 安全校验（Host/Origin/256KiB/响应头）、ifInstanceId 409 与原子排空（活跃 Run 阻断、单独 waiting Case 不阻断）', async () => {
  const dir = makeTempDir('ovsr-gate1-drain-');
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

  // 1. 非空 AGY_OVERSEER_WORKER_ROLE 阻断 Sidecar 启动；空串与空白放行
  await assert.rejects(
    () =>
      startSidecar({
        layout,
        env: createNonWorkerEnv({ AGY_OVERSEER_WORKER_ROLE: 'reviewer' }),
      }),
    (err: unknown) => (err as { code?: string }).code === ERROR_CODES.RECURSION_BLOCKED,
  );

  let shutdownCount = 0;
  const fakeDriver = createFakeDriver({ id: 'fake', defaultScript: { autoSettle: false } });
  const registry = new DriverRegistry().registerAdapter(fakeDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env: createNonWorkerEnv({ AGY_OVERSEER_WORKER_ROLE: '   ' }), // 纯空白放行
    onShutdown: () => {
      shutdownCount += 1;
    },
  });

  const { port, instanceId } = sidecar.runtime;
  const validHost = `127.0.0.1:${port}`;

  try {
    // 2. GET /v1/health 校验全部必需字段与响应头
    const healthRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/v1/health',
      headers: { host: validHost },
    });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.headers['x-overseer-version'], OVERSEER_VERSION);
    assert.equal(healthRes.headers['x-overseer-instance-id'], instanceId);
    assert.equal(healthRes.headers['x-ovsr-profile'], 'next');
    const healthJson = JSON.parse(healthRes.bodyText) as Record<string, unknown>;
    assert.equal(healthJson['ok'], true);
    assert.equal(healthJson['ready'], true);
    assert.equal(healthJson['draining'], false);
    assert.equal(healthJson['ipcMajor'], IPC_MAJOR);
    assert.equal(healthJson['port'], port);
    assert.deepEqual(healthJson['features'], [
      'workspace_v4',
      'cases_v1',
      'case_expected_revision',
      'workers_hot_reload',
      'atomic_drain',
    ]);

    // 3. 安全门禁：含 Origin 403、错 Host 403、超 256 KiB 请求体 413
    const originRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/v1/health',
      headers: { host: validHost, origin: 'http://evil.local' },
    });
    assert.equal(originRes.statusCode, 403);

    const badHostRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/v1/health',
      headers: { host: 'evil.local:1234' },
    });
    assert.equal(badHostRes.statusCode, 403);

    const tooLargeBody = JSON.stringify({ op: 'query', pad: 'x'.repeat(260 * 1024) });
    const tooLargeRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: {
        host: validHost,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(tooLargeBody)),
      },
      body: tooLargeBody,
    });
    assert.equal(tooLargeRes.statusCode, 413);

    // 4. reload 缺少或错 ifInstanceId -> 409 INSTANCE_MISMATCH
    const badReload = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: 'sc-wrong' }),
    });
    assert.equal(badReload.statusCode, 409);

    // 5. 启动活跃 Run -> reload 必须返 409 BUSY 且回滚 draining=false
    const dispatchRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'dispatch',
        input: {
          requestId: 'req-busy-drain',
          adapter: 'fake',
          purpose: 'consult',
          brief: 'active run blocks drain',
          projectPath: workspaceDir,
        },
      }),
    });
    assert.equal(dispatchRes.statusCode, 200);
    const { runId, caseId } = (JSON.parse(dispatchRes.bodyText) as {
      data: { runId: string; caseId: string };
    }).data;

    const busyReload = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: instanceId }),
    });
    assert.equal(busyReload.statusCode, 409);
    assert.equal(
      (JSON.parse(busyReload.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.BUSY,
    );

    // 确认 draining 已回滚为 false
    const afterBusyHealth = JSON.parse(
      (
        await rawHttpRequest({
          port,
          method: 'GET',
          path: '/v1/health',
          headers: { host: validHost },
        })
      ).bodyText,
    ) as { draining: boolean; ready: boolean };
    assert.equal(afterBusyHealth.draining, false);
    assert.equal(afterBusyHealth.ready, true);

    // 6. 让 Run 以 failed 结束使 Case 落 waiting（此时 activeRuns=0、waitingCases=1）
    fakeDriver.getController(runId)?.fail('need_human_check');
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const st = sidecar.store?.queryCaseStatus(caseId);
      if (st?.state === 'waiting') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sidecar.store?.queryCaseStatus(caseId)?.state, 'waiting');

    // 6b. 另一活跃 HTTP 请求在途时，reload 必须因 activeHttpRequests > 1 返 409 BUSY 且回滚 draining
    const slowReq = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
    });
    const slowRespPromise = new Promise<number>((resolve, reject) => {
      slowReq.on('response', (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode ?? 0));
      });
      slowReq.on('error', reject);
    });
    slowReq.write('{"op":"query","input":');
    await new Promise((r) => setTimeout(r, 30));

    const httpBusyReload = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: instanceId }),
    });
    assert.equal(httpBusyReload.statusCode, 409);
    assert.equal(
      (JSON.parse(httpBusyReload.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.BUSY,
    );

    slowReq.end('{"view":"projects"}}');
    assert.equal(await slowRespPromise, 200);

    // 7. 活跃 HTTP 请求结束后（单独 waiting Case 不阻断排空），reload 返回 202 并触发一次退出
    const okReload = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: instanceId }),
    });
    assert.equal(okReload.statusCode, 202);

    // 等待响应刷出后仅触发一次退出
    const exitDeadline = Date.now() + 3_000;
    while (shutdownCount === 0 && Date.now() < exitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(shutdownCount, 1, 'reload 202 后应严格触发一次按序退出');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 1 接缝 6 补强：空闲超时自动排空退出', async () => {
  const dir = makeTempDir('ovsr-gate1-idle-');
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  let shutdowns = 0;
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 60,
    env,
    onShutdown: () => {
      shutdowns += 1;
    },
  });

  try {
    const deadline = Date.now() + 2_000;
    while (shutdowns === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(shutdowns, 1, '空闲计时到期应触发按序关停');
    assert.equal(fs.existsSync(layout.runtimeStatePath), false);
    assert.equal(fs.existsSync(layout.lockPath), false);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 1 回归：draining=true 旧实例严禁被 SidecarLauncher 误复用，503 SIDECAR_OFFLINE 单次重连切至新实例', async () => {
  const dir = makeTempDir('ovsr-gate1-draining-probe-');
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });
  fs.mkdirSync(layout.pluginDataDir, { recursive: true });
  const fakeEntry = path.join(dir, 'fake-sidecar.mjs');
  fs.writeFileSync(fakeEntry, '// placeholder\n', 'utf8');

  // 模拟一个正在 draining=true 的旧 Sidecar（/v1/health 返 200 draining:true，/v1/call 返 503 SIDECAR_OFFLINE）
  const drainingServer = http.createServer((req, res) => {
    res.writeHead(req.url === '/v1/health' ? 200 : 503, { 'content-type': 'application/json' });
    if (req.url === '/v1/health') {
      res.end(
        JSON.stringify({
          ok: true,
          ready: false,
          draining: true,
          instanceId: 'sc-draining-old',
          profile: 'next',
          ipcMajor: IPC_MAJOR,
          version: OVERSEER_VERSION,
          pid: process.pid,
          startedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        ok: false,
        instanceId: 'sc-draining-old',
        profile: 'next',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'draining' },
      }),
    );
  });

  await new Promise<void>((resolve) => drainingServer.listen(0, '127.0.0.1', () => resolve()));
  const oldAddr = drainingServer.address();
  assert.ok(oldAddr && typeof oldAddr !== 'string');

  fs.writeFileSync(
    layout.runtimeStatePath,
    JSON.stringify({
      host: '127.0.0.1',
      port: oldAddr.port,
      pid: process.pid,
      instanceId: 'sc-draining-old',
      ipcMajor: IPC_MAJOR,
      profile: 'next',
      version: OVERSEER_VERSION,
      startedAt: '2026-01-01T00:00:00.000Z',
    }),
    'utf8',
  );

  let spawned = 0;
  let newHandle: Awaited<ReturnType<typeof startSidecar>> | null = null;
  const launcher = new SidecarLauncher({
    layout,
    sidecarEntryPath: fakeEntry,
    pollIntervalMs: 20,
    startTimeoutMs: 4_000,
    env,
    spawnSidecar: () => {
      spawned += 1;
      void startSidecar({ layout, onExisting: 'reuse', idleTimeoutMs: 0, env }).then((h) => {
        newHandle = h;
      });
    },
  });

  try {
    // 1. 旧实例 draining: true 时，ensureSidecar 绝不能复用旧实例，必须拉起新实例
    const client = new IpcClient({
      port: oldAddr.port,
      expectedInstanceId: 'sc-draining-old',
      expectedProfile: 'next',
      reconnect: async () => {
        const refreshed = await launcher.ensureSidecar();
        return {
          host: refreshed.host,
          port: refreshed.port,
          expectedInstanceId: refreshed.instanceId,
          expectedProfile: 'next',
        };
      },
    });

    const resp = await client.request<{ ok: boolean; data: { items: unknown[] } }>({
      method: 'POST',
      path: '/v1/call',
      body: { op: 'query', input: { view: 'projects' } },
      isWrite: false,
    });
    assert.equal(resp.statusCode, 200);
    assert.equal(resp.body.ok, true);
    assert.equal(spawned, 1, 'draining 旧实例不可复用，必须触发拉起新 Sidecar 并重连成功');
    assert.ok(newHandle);
    assert.notEqual(
      (newHandle as Awaited<ReturnType<typeof startSidecar>>).runtime.instanceId,
      'sc-draining-old',
    );
  } finally {
    await new Promise<void>((resolve) => drainingServer.close(() => resolve()));
    if (newHandle) {
      await (newHandle as Awaited<ReturnType<typeof startSidecar>>).close();
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 1 回归 2：客户端在异步工作区探测期间断连后，reload 仍被 activeHandlers 阻断 409 BUSY，杜绝排空期启动新 Run', async () => {
  const dir = makeTempDir('ovsr-gate1-disconnect-drain-');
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

  let probeEntered!: () => void;
  const probeEnteredPromise = new Promise<void>((r) => {
    probeEntered = r;
  });
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((r) => {
    releaseProbe = r;
  });

  const fakeDriver = createFakeDriver({ id: 'fake', defaultScript: { autoSettle: true } });
  const registry = new DriverRegistry().registerAdapter(fakeDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
    probeWorkspaceFn: async (cwd) => {
      probeEntered();
      await probeGate;
      const key = `dir:${cwd.replaceAll('\\', '/').toLowerCase()}`;
      return {
        cwd,
        checkoutRoot: cwd,
        checkoutKey: key,
        repoKey: key,
        cwdRel: '.',
        gitState: 'non_git',
      };
    },
  });

  const { port, instanceId } = sidecar.runtime;
  const validHost = `127.0.0.1:${port}`;

  try {
    // 1. 发起 dispatch 并在进入异步 probeWorkspace 后立刻强行断开客户端连接
    const payload = JSON.stringify({
      op: 'dispatch',
      input: {
        requestId: 'req-disconnect-race',
        adapter: 'fake',
        purpose: 'implement',
        brief: 'disconnect during probe',
        projectPath: workspaceDir,
      },
    });
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/call',
      headers: {
        host: validHost,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
    });
    req.on('error', () => {
      // 主动销毁触发的客户端错误忽略
    });
    req.end(payload);

    await probeEnteredPromise;
    req.destroy();
    await new Promise((r) => setTimeout(r, 30));

    // 2. 此时客户端已断开，但异步派发尚未结束：reload 必须返 409 BUSY 且绝不进入 draining=true
    const reloadWhileInFlight = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: instanceId }),
    });
    assert.equal(reloadWhileInFlight.statusCode, 409);
    assert.equal(
      (JSON.parse(reloadWhileInFlight.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.BUSY,
    );

    // 3. 放行探测并等待派发与 Run 自然完成，之后 reload 才允许 202 排空
    releaseProbe();
    const waitDoneDeadline = Date.now() + 3_000;
    while (Date.now() < waitDoneDeadline) {
      const counts = sidecar.engine?.getActivityCounts();
      const reqSnap = sidecar.store?.queryRequest('req-disconnect-race');
      if (reqSnap && counts && counts.activeRuns === 0 && counts.inFlightTasks === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const reloadAfterDone = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: instanceId }),
    });
    assert.equal(reloadAfterDone.statusCode, 202);
  } finally {
    releaseProbe();
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
