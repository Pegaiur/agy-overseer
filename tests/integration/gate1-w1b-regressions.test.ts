// tests/integration/gate1-w1b-regressions.test.ts — W1B 缺陷 2 / 3 / 5 / 7 真实回环集成回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ERROR_CODES,
  normalizeSingleDispatch,
  type SignalsPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createRuntimeLayout, foldPathKey, readRuntimeState, realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { DEFAULT_IPC_STOP_TIMEOUT_MS, createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';
import { waitUntil } from '../support/test-wait.ts';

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

async function callMcpToolRaw(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
) {
  return await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
}

test('缺陷 2 回归：overseer_stop 放宽 IPC 超时（>=15s）不误报 WRITE_UNCERTAIN，真实超时保留可查询 requestId', async () => {
  assert.ok(
    DEFAULT_IPC_STOP_TIMEOUT_MS >= 15_000,
    `默认 stop IPC 超时须 >= 15000ms，当前为 ${DEFAULT_IPC_STOP_TIMEOUT_MS}`,
  );

  const dir = makeTempDir('ovsr-fix2-stop-timeout-');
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

  const okEv: StopEvidence = {
    protocolStop: true,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  };
  const slowStopDriver = createFakeDriver({
    id: 'fake',
    defaultScript: {
      autoSettle: false,
      onStop: async (_cause, ctrl) => {
        await new Promise((r) => setTimeout(r, 180));
        ctrl.cancel('stopped_after_graceful', { stopEvidence: okEv });
        return okEv;
      },
    },
  });
  const registry = new DriverRegistry().registerAdapter(slowStopDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    // 1. 注入短默认超时（80ms），但 stopMs 放宽至 2000ms：耗时 180ms 的真实回环 overseer_stop 绝不误报 WRITE_UNCERTAIN
    const mcp = createMcpServer({
      layout,
      env,
      ipcTimeouts: { defaultMs: 80, writeMs: 1_000, stopMs: 2_000 },
    });

    const dispResp = await callMcpToolRaw(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-fix2-run1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'slow stop run',
      projectPath: workspaceDir,
    });
    const dispData = (dispResp?.result as { structuredContent: { data: { runId: string } } })
      .structuredContent.data;

    // 等待进入 running
    await waitUntil(
      () => sidecar.store?.queryRunStatus(dispData.runId)?.status === 'running',
      {
        timeoutMs: 2_000,
        intervalMs: 10,
        label: `首次派发 Run ${dispData.runId} 进入 running`,
      },
    );

    const stopResp = await callMcpToolRaw(mcp, 2, 'overseer_stop', {
      requestId: 'req-fix2-stop1',
      runId: dispData.runId,
    });
    const stopResult = stopResp?.result as {
      isError?: boolean;
      structuredContent: { ok: boolean; data?: { stoppedRunIds: string[] } };
    };
    assert.equal(stopResult.isError, undefined, 'stop 在放宽超时内完成绝不得误报 WRITE_UNCERTAIN');
    assert.equal(stopResult.structuredContent.ok, true);
    assert.deepEqual(stopResult.structuredContent.data?.stoppedRunIds, [dispData.runId]);

    // 2. 当真实耗时超过 stopMs 时返回不确定写入错误，且保留可查询的 requestId（含省略 requestId 时自动生成的 ID）
    const tightMcp = createMcpServer({
      layout,
      env,
      ipcTimeouts: { defaultMs: 2_000, writeMs: 2_000, stopMs: 50 },
    });
    const disp2Resp = await callMcpToolRaw(tightMcp, 3, 'overseer_dispatch', {
      requestId: 'req-fix2-run2',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'uncertain stop run',
      projectPath: workspaceDir,
    });
    const disp2Data = (disp2Resp?.result as { structuredContent: { data: { runId: string } } })
      .structuredContent.data;
    await waitUntil(
      () => sidecar.store?.queryRunStatus(disp2Data.runId)?.status === 'running',
      {
        timeoutMs: 2_000,
        intervalMs: 10,
        label: `第二次派发 Run ${disp2Data.runId} 进入 running`,
      },
    );

    const uncertainResp = await callMcpToolRaw(tightMcp, 4, 'overseer_stop', {
      runId: disp2Data.runId,
    });
    const uncertainResult = uncertainResp?.result as {
      isError?: boolean;
      structuredContent: {
        ok: false;
        error: { code: string; next: string; requestId?: string; reason?: string };
      };
    };
    assert.equal(uncertainResult.isError, true);
    assert.equal(uncertainResult.structuredContent.error.next, 'query_request');
    const recoveredReqId = uncertainResult.structuredContent.error.requestId;
    assert.ok(
      typeof recoveredReqId === 'string' && recoveredReqId.length > 0,
      '不确定写入错误必须保留可查询的 requestId',
    );

    // 等待 Sidecar 停稳定稿后，用错误中保留的 requestId 经只读 query(request) 真实查到控制帖
    await waitUntil(
      () => {
        const req = sidecar.store?.queryRequest(recoveredReqId);
        const run = sidecar.store?.queryRunStatus(disp2Data.runId);
        return Boolean(req) && req!.pending === false && run?.status === 'cancelled';
      },
      {
        timeoutMs: 3_000,
        intervalMs: 15,
        label: `第二次停止 Run ${disp2Data.runId} 停稳定稿且控制帖 ${recoveredReqId} 完成收口`,
      },
    );
    const qResp = await callMcpToolRaw(tightMcp, 5, 'overseer_query', {
      view: 'request',
      requestId: recoveredReqId,
    });
    const qResult = qResp?.result as {
      structuredContent: { ok: boolean; data?: { requestId: string; action: string } };
    };
    assert.equal(qResult.structuredContent.ok, true);
    assert.equal(qResult.structuredContent.data?.requestId, recoveredReqId);
    assert.equal(qResult.structuredContent.data?.action, 'stop');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('缺陷 3 与缺陷 7 回归：projectPath+projectId 双传互斥拒收不污染映射；既有 requestId 换不可用驱动报 REQUEST_CONFLICT', async () => {
  const dir = makeTempDir('ovsr-fix3-fix7-');
  const dirA = path.join(dir, 'project-a');
  const dirB = path.join(dir, 'project-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const fakeDriver = createFakeDriver({
    id: 'fake',
    defaultScript: {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'ok', endTurnReceived: true },
    },
  });
  const registry = new DriverRegistry().registerAdapter(fakeDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  const { port } = sidecar.runtime;
  const validHost = `127.0.0.1:${port}`;

  try {
    const mcp = createMcpServer({ layout, env });

    // 1. 先在 dirA 正常派发，登记 projectId -> dirA 映射
    const d1Resp = await callMcpToolRaw(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-dir-a-1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'seed project A',
      projectPath: dirA,
    });
    const d1Result = d1Resp?.result as {
      structuredContent: { ok: boolean; data: { runId: string; caseId: string } };
    };
    assert.equal(d1Result.structuredContent.ok, true);

    const projQuery = await callMcpToolRaw(mcp, 2, 'overseer_query', { view: 'projects' });
    const projectsBefore = (
      projQuery?.result as {
        structuredContent: { data: { projects: Array<{ projectId: string; projectRoot: string }> } };
      }
    ).structuredContent.data.projects;
    assert.equal(projectsBefore.length, 1);
    const projAId = projectsBefore[0]!.projectId;
    assert.equal(foldPathKey(projectsBefore[0]!.projectRoot), foldPathKey(realpathSafe(dirA)));

    // 2. 缺陷 3：双传 projectPath(dirB) + projectId(projAId) 在全部外部写入边界一律拒收（含 case close 与空白/非字符串选择器）
    const mcpDualDispatch = await callMcpToolRaw(mcp, 3, 'overseer_dispatch', {
      requestId: 'req-dual-mcp-1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'must fail',
      projectPath: dirB,
      projectId: projAId,
    });
    assert.equal(mcpDualDispatch?.error?.code, -32602);
    assert.equal(
      (mcpDualDispatch?.error?.data as { code?: string })?.code,
      ERROR_CODES.INVALID_INPUT,
    );

    const mcpDualCaseOpen = await callMcpToolRaw(mcp, 4, 'overseer_case', {
      action: 'open',
      requestId: 'req-dual-mcp-2',
      brief: 'must fail case open',
      members: [{ id: 'm1', adapter: 'fake', purpose: 'consult' }],
      cwd: dirB,
      projectId: projAId,
    });
    assert.equal(mcpDualCaseOpen?.error?.code, -32602);
    assert.equal(
      (mcpDualCaseOpen?.error?.data as { code?: string })?.code,
      ERROR_CODES.INVALID_INPUT,
    );

    const mcpDualCaseClose = await callMcpToolRaw(mcp, 401, 'overseer_case', {
      action: 'close',
      requestId: 'req-dual-mcp-close',
      caseId: d1Result.structuredContent.data.caseId,
      expectedRevision: 1,
      projectPath: dirB,
      projectId: projAId,
    });
    assert.equal(mcpDualCaseClose?.error?.code, -32602);
    assert.ok(
      Array.isArray((mcpDualCaseClose?.error?.data as { unknownKeys?: string[] })?.unknownKeys),
    );

    const httpDual = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'dispatch',
        input: {
          requestId: 'req-dual-http-1',
          adapter: 'fake',
          purpose: 'consult',
          brief: 'must fail at sidecar',
          projectPath: dirB,
          projectId: projAId,
        },
      }),
    });
    assert.equal(httpDual.statusCode, 400);
    assert.equal(
      (JSON.parse(httpDual.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.INVALID_INPUT,
    );

    // 直接 HTTP 派发传入有效路径 + 空白/非字符串 projectId 同样必须报 INVALID_INPUT 且不写入控制帖
    const httpBlankProjectId = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'dispatch',
        input: {
          requestId: 'req-dual-http-blank-projid',
          adapter: 'fake',
          purpose: 'consult',
          brief: 'blank projectId must fail',
          projectPath: dirB,
          projectId: '   ',
        },
      }),
    });
    assert.equal(httpBlankProjectId.statusCode, 400);
    assert.equal(
      (JSON.parse(httpBlankProjectId.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.INVALID_INPUT,
    );
    assert.equal(sidecar.store!.queryRequest('req-dual-http-blank-projid'), null);

    // 直接 HTTP case(close) 双传有效 projectPath + projectId 必须报 400 INVALID_INPUT
    const httpDualCaseClose = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'case',
        input: {
          action: 'close',
          requestId: 'req-dual-http-close',
          caseId: d1Result.structuredContent.data.caseId,
          projectPath: dirB,
          projectId: projAId,
        },
      }),
    });
    assert.equal(httpDualCaseClose.statusCode, 400);
    assert.equal(
      (JSON.parse(httpDualCaseClose.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.INVALID_INPUT,
    );

    // 核实原 projectId -> project_root 映射完全未受 dirB 污染
    const projectsAfter = sidecar.store!.listProjects();
    assert.equal(projectsAfter.length, 1);
    assert.equal(projectsAfter[0]!.projectId, projAId);
    assert.equal(foldPathKey(projectsAfter[0]!.projectRoot), foldPathKey(realpathSafe(dirA)));

    // 3. 缺陷 7：既有 requestId 改换不可用驱动名必须报 REQUEST_CONFLICT，严禁提前报 UNSUPPORTED/DRIVER_UNAVAILABLE
    const conflictMcpResp = await callMcpToolRaw(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-dir-a-1',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'seed project A',
      projectPath: dirA,
    });
    const conflictMcpResult = conflictMcpResp?.result as {
      isError?: boolean;
      structuredContent: { ok: false; error: { code: string } };
    };
    assert.equal(conflictMcpResult.isError, true);
    assert.equal(
      conflictMcpResult.structuredContent.error.code,
      ERROR_CODES.REQUEST_CONFLICT,
      '既有 requestId 改换不可用驱动名必须报 REQUEST_CONFLICT 而非 UNSUPPORTED',
    );

    const conflictHttp = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/v1/call',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'dispatch',
        input: {
          requestId: 'req-dir-a-1',
          adapter: 'nonexistent-driver',
          purpose: 'consult',
          brief: 'seed project A',
          projectPath: dirA,
        },
      }),
    });
    assert.equal(conflictHttp.statusCode, 409);
    assert.equal(
      (JSON.parse(conflictHttp.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.REQUEST_CONFLICT,
    );

    // 全新 requestId 使用不可用驱动名仍如实报 UNSUPPORTED（Sidecar 内部 DRIVER_UNAVAILABLE -> 501）
    const freshUnsupported = await callMcpToolRaw(mcp, 6, 'overseer_dispatch', {
      requestId: 'req-fresh-unavail-1',
      adapter: 'nonexistent-driver',
      purpose: 'consult',
      brief: 'new request with unavailable driver',
      projectPath: dirA,
    });
    const freshResult = freshUnsupported?.result as {
      isError?: boolean;
      structuredContent: { ok: false; error: { code: string } };
    };
    assert.equal(freshResult.isError, true);
    assert.equal(freshResult.structuredContent.error.code, ERROR_CODES.UNSUPPORTED);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('缺陷 5 回归（集成）：启动补发 pendingWakes 挂起期间不阻塞返回关停句柄、reload 返 409 BUSY 且关停入口可交叠有界收口', async () => {
  const dir = makeTempDir('ovsr-fix5-reload-wake-');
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

  // 1. 预先在账本种入一条旧实例孤儿运行，使重启 recover() 产生 pendingWakes
  const seedStore = await openStore(layout.dbPath);
  const plan = normalizeSingleDispatch({ brief: 'seed crash', adapter: 'fake', purpose: 'consult' });
  const folded = foldPathKey(workspaceDir);
  seedStore.startCase({
    requestId: 'req-seed-orphan-wake',
    instanceId: 'sc-previous-crashed',
    projectId: 'proj-seed',
    projectRoot: workspaceDir,
    frozenCwd: folded,
    workspace: {
      cwd: workspaceDir,
      checkoutRoot: workspaceDir,
      checkoutKey: `dir:${folded}`,
      repoKey: `dir:${folded}`,
      cwdRel: '.',
      gitState: 'non_git',
    },
    title: plan.title,
    brief: plan.brief,
    adapter: plan.adapter,
    purpose: plan.purpose,
    access: plan.access,
    canonicalIntent: plan.canonicalIntent,
  });
  seedStore.close();

  // 2. 注入写入挂起的 SignalsPort 启动 Sidecar：startSidecar 必须立刻返回含 close() 的句柄（不阻塞 CLI 退出信号注册）
  let wakeWriteEntered!: () => void;
  const wakeWriteEnteredPromise = new Promise<void>((r) => {
    wakeWriteEntered = r;
  });
  let releaseWakeWrite!: () => void;
  const wakeWriteGate = new Promise<void>((r) => {
    releaseWakeWrite = r;
  });

  const hangingSignals: SignalsPort = {
    async writeDone(id) {
      wakeWriteEntered();
      await wakeWriteGate;
      return id;
    },
    readDone() {
      return null;
    },
    prune() {
      return 0;
    },
  };

  let shutdownCalls = 0;
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    signals: hangingSignals,
    env,
    onShutdown: () => {
      shutdownCalls += 1;
    },
  });

  try {
    // 等待后台补发进入 writeDone 挂起
    await wakeWriteEnteredPromise;
    const rt = readRuntimeState(layout.runtimeStatePath);
    assert.ok(rt, '进入 flushPendingWakes 前运行态文件应已发布');
    const validHost = `127.0.0.1:${rt.port}`;

    // 3. 信号补发挂起期间发 POST /v1/admin/reload 必须返 409 BUSY 且回滚 draining=false
    const reloadWhileFlushing = await rawHttpRequest({
      port: rt.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: rt.instanceId }),
    });
    assert.equal(reloadWhileFlushing.statusCode, 409);
    assert.equal(
      (JSON.parse(reloadWhileFlushing.bodyText) as { error: { code: string } }).error.code,
      ERROR_CODES.BUSY,
    );

    const healthDuringFlush = JSON.parse(
      (
        await rawHttpRequest({
          port: rt.port,
          method: 'GET',
          path: '/v1/health',
          headers: { host: validHost },
        })
      ).bodyText,
    ) as { draining: boolean; ready: boolean };
    assert.equal(healthDuringFlush.draining, false);
    assert.equal(healthDuringFlush.ready, true);

    // 4. 在补发仍持续挂起时直接触发真实关停入口 sidecar.close()：必须进入 flushSignals(200) 有界等待后有序关停
    const closeStartedAt = Date.now();
    await sidecar.close();
    const closeElapsed = Date.now() - closeStartedAt;
    assert.ok(
      closeElapsed >= 150 && closeElapsed < 1_000,
      `挂起补发期间关停应经 flushSignals(200) 有界收口，实测 ${closeElapsed}ms`,
    );
    assert.equal(shutdownCalls, 1, '关停入口应完整触发有序关停');
    assert.equal(fs.existsSync(layout.runtimeStatePath), false, '关停后运行态文件应已清理');
    assert.equal(fs.existsSync(layout.lockPath), false, '关停后锁文件应已清理');

    // 5. 放行滞后挂起的 writeDone 不得抛未处理拒绝；重启后 pendingWakes 仍在，放行后 reload 正常返 202
    releaseWakeWrite();
    await sidecar.pendingWakeFlush;

    const sidecar2 = await startSidecar({
      layout,
      onExisting: 'error',
      idleTimeoutMs: 0,
      env,
    });
    try {
      await sidecar2.pendingWakeFlush;
      const reloadAfterFlush = await rawHttpRequest({
        port: sidecar2.runtime.port,
        method: 'POST',
        path: '/v1/admin/reload',
        headers: {
          host: `127.0.0.1:${sidecar2.runtime.port}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ifInstanceId: sidecar2.runtime.instanceId }),
      });
      assert.equal(reloadAfterFlush.statusCode, 202);
    } finally {
      await sidecar2.close();
    }
  } finally {
    releaseWakeWrite();
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
