// tests/integration/gate0-workspace.test.ts — Gate 0 集成测试：workspace:* 跨包直跑、entry.ts 零自启、单飞并发回收防双启动、跨 profile 隔离与越代 Fail-Closed

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { ContractError, ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES } from '@ovsr/protocol/tools';
import { IpcClient, createRuntimeLayout } from '@ovsr/platform';
import { SidecarLauncher, attachStdioTransport, createMcpServer } from '@ovsr/mcp';
import { startSidecar } from '@ovsr/sidecar';
import { assertNodeBundleIsolation } from '../../scripts/build.ts';
import { createIsolatedOfflineEnv, createNonWorkerEnv } from '../support/test-env.ts';
import { makeRealTempDir, rmTempDirSafe } from '../support/test-fs.ts';
import { createUtf8LineSplitter, waitUntil } from '../support/test-wait.ts';

test('独立隔离 Worker 冷导入 entry.ts 严格零自启（绕过主线程模块缓存，无文件/锁/端口副作用）', async () => {
  const dir = makeRealTempDir('ovsr-no-autostart-');
  const observedDataDir = path.join(dir, 'observed-data');
  fs.mkdirSync(observedDataDir, { recursive: true });

  const workerCode = `
    import { parentPort } from 'node:worker_threads';
    const sidecarMod = await import('@ovsr/sidecar/entry');
    const mcpMod = await import('@ovsr/mcp/entry');
    const activeHandles = typeof process._getActiveHandles === 'function'
      ? process._getActiveHandles().filter((h) => h && h.constructor && h.constructor.name === 'Server').length
      : 0;
    parentPort.postMessage({
      hasStartSidecar: typeof sidecarMod.startSidecar === 'function',
      hasCreateMcpServer: typeof mcpMod.createMcpServer === 'function',
      activeServers: activeHandles,
    });
  `;

  try {
    const result = await new Promise<{
      hasStartSidecar: boolean;
      hasCreateMcpServer: boolean;
      activeServers: number;
    }>((resolve, reject) => {
      const worker = new Worker(workerCode, {
        eval: true,
        env: { ...process.env, OVSR_PLUGIN_DATA: observedDataDir },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code !== 0) reject(new Error(`冷导入校验 Worker 异常退出：code=${code}`));
      });
    });

    assert.equal(result.hasStartSidecar, true);
    assert.equal(result.hasCreateMcpServer, true);
    assert.equal(result.activeServers, 0, '冷导入 entry.ts 不得开启任何监听 Server');
    assert.deepEqual(fs.readdirSync(observedDataDir), [], '冷导入 entry.ts 不得在 PLUGIN_DATA 落盘任何文件');
  } finally {
    await rmTempDirSafe(dir);
  }
});

test('Sidecar 真实 HTTP /health、单飞锁防双启动与错 instanceId HTTP 409 拒收', async () => {
  const dir = makeRealTempDir('ovsr-sidecar-int-');
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
  });

  const env = createNonWorkerEnv();
  const handle = await startSidecar({ layout, onExisting: 'error', env });
  try {
    assert.equal(handle.reused, false);
    assert.equal(handle.runtime.ipcMajor, IPC_MAJOR);
    assert.equal(handle.runtime.version, OVERSEER_VERSION);
    assert.ok(fs.existsSync(layout.runtimeStatePath));
    assert.ok(fs.existsSync(layout.lockPath));

    // 正常 instanceId 通过
    const okClient = new IpcClient({
      host: handle.runtime.host,
      port: handle.runtime.port,
      expectedInstanceId: handle.runtime.instanceId,
      expectedProfile: 'next',
    });
    const health = await okClient.health();
    assert.equal(health.ok, true);
    assert.equal(health.instanceId, handle.runtime.instanceId);

    // 错 instanceId 被服务端 409 拒收
    const wrongClient = new IpcClient({
      host: handle.runtime.host,
      port: handle.runtime.port,
      expectedInstanceId: 'sc-wrong-instance-id',
      expectedProfile: 'next',
    });
    await assert.rejects(
      () => wrongClient.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    // 错 profile 头同样被服务端 409 拒收
    const wrongProfileClient = new IpcClient({
      host: handle.runtime.host,
      port: handle.runtime.port,
      expectedInstanceId: handle.runtime.instanceId,
      expectedProfile: 'release',
    });
    await assert.rejects(
      () => wrongProfileClient.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    // 单飞锁防双启动：onExisting='error' 抛 BUSY，onExisting='reuse' 复用原实例
    await assert.rejects(
      () => startSidecar({ layout, onExisting: 'error', env }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );

    const reused = await startSidecar({ layout, onExisting: 'reuse', env });
    assert.equal(reused.reused, true);
    assert.equal(reused.runtime.instanceId, handle.runtime.instanceId);
    assert.equal(reused.runtime.port, handle.runtime.port);
    await reused.close();
  } finally {
    await handle.close();
    assert.equal(fs.existsSync(layout.runtimeStatePath), false);
    assert.equal(fs.existsSync(layout.lockPath), false);
    await rmTempDirSafe(dir);
  }
});

test('双 Worker 线程屏障并发启动（预置失效主锁与失效 .reclaim 锁）严格零双启动', async () => {
  const dir = makeRealTempDir('ovsr-worker-barrier-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: dir });

  // 预置崩溃遗留的死 PID 主锁与失效 .reclaim 锁
  fs.writeFileSync(
    path.join(dataDir, 'sidecar.lock'),
    JSON.stringify({
      pid: 999_999,
      instanceId: 'sc-dead-owner',
      profile: 'next',
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dataDir, 'sidecar.lock.reclaim'),
    JSON.stringify({
      pid: 999_998,
      instanceId: 'rc-dead-reclaim',
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    'utf8',
  );

  const sab = new SharedArrayBuffer(8);
  const barrier = new Int32Array(sab);
  // barrier[0]: 就绪计数；barrier[1]: 放行/中止信号（0 等待，1 放行，2 中止）
  const BARRIER_WAIT_TIMEOUT_MS = 10_000;
  const WORKER_EXIT_TIMEOUT_MS = 5_000;

  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { createRuntimeLayout } from '@ovsr/platform';
    import { startSidecar } from '@ovsr/sidecar/entry';

    let shutdownRequested = false;
    const shutdownPromise = new Promise((resolve) => {
      parentPort.once('message', (msg) => {
        if (msg === 'shutdown') shutdownRequested = true;
        resolve(msg);
      });
    });

    const view = new Int32Array(workerData.sab);
    Atomics.add(view, 0, 1);
    Atomics.notify(view, 0);
    const waitResult = Atomics.wait(view, 1, 0, workerData.barrierTimeoutMs);

    if (waitResult === 'timed-out' || Atomics.load(view, 1) !== 1) {
      parentPort.postMessage({
        aborted: true,
        reason: waitResult === 'timed-out' ? 'barrier_timeout' : 'barrier_aborted',
      });
    } else {
      const layout = createRuntimeLayout({
        profile: 'next',
        mode: 'dev',
        rootDir: workerData.rootDir,
        pluginDataDir: workerData.dataDir,
        tempDir: workerData.tempDir,
        homeDir: workerData.homeDir,
        env: workerData.env,
      });
      const handle = await startSidecar({
        layout,
        onExisting: 'reuse',
        env: workerData.env,
      });

      parentPort.postMessage({
        aborted: false,
        reused: handle.reused,
        instanceId: handle.runtime.instanceId,
        port: handle.runtime.port,
      });

      if (!shutdownRequested) {
        await shutdownPromise;
      }
      await handle.close();
    }
  `;

  const workers: Worker[] = [];
  const exitedWorkers = new WeakSet<Worker>();
  const workerExitPromises = new Map<Worker, Promise<void>>();
  let earlyWorkerError: Error | null = null;
  type WorkerResult = {
    aborted: boolean;
    reason?: string;
    reused?: boolean;
    instanceId?: string;
    port?: number;
  };
  try {
    const startPromises: Array<Promise<WorkerResult>> = [];
    for (let i = 0; i < 2; i += 1) {
      const worker = new Worker(workerCode, {
        eval: true,
        env: iso.env,
        workerData: {
          sab,
          rootDir: dir,
          dataDir,
          tempDir: iso.tempDir,
          homeDir: iso.homeDir,
          env: iso.env,
          barrierTimeoutMs: BARRIER_WAIT_TIMEOUT_MS,
        },
      });
      workers.push(worker);
      const exitPromise = new Promise<void>((resolve) => {
        worker.once('exit', () => {
          exitedWorkers.add(worker);
          resolve();
        });
      });
      workerExitPromises.set(worker, exitPromise);

      const startPromise = new Promise<WorkerResult>((resolve, reject) => {
        let settled = false;
        const finishResolve = (msg: WorkerResult) => {
          if (settled) return;
          settled = true;
          resolve(msg);
        };
        const finishReject = (err: unknown) => {
          const normalized = err instanceof Error ? err : new Error(String(err));
          if (!earlyWorkerError) earlyWorkerError = normalized;
          if (settled) return;
          settled = true;
          reject(normalized);
        };
        worker.once('message', (msg) => finishResolve(msg as WorkerResult));
        worker.once('error', finishReject);
        worker.once('exit', (code) => {
          if (!settled) {
            finishReject(new Error(`并发启动 Worker[${i}] 在返回结果前已退出：code=${code}`));
          }
        });
      });
      // 防止主线程先因屏障超时失败时滞后 rejection 触发 UnhandledPromiseRejection
      startPromise.catch(() => undefined);
      startPromises.push(startPromise);
    }

    // 等待两个 Worker 全部抵达屏障后同一时刻唤醒
    await waitUntil(
      () => {
        if (earlyWorkerError) throw earlyWorkerError;
        return Atomics.load(barrier, 0) === 2;
      },
      {
        timeoutMs: 5_000,
        intervalMs: 10,
        label: '双 Worker 抵达并发启动屏障',
      },
    );
    Atomics.store(barrier, 1, 1);
    Atomics.notify(barrier, 1);

    const results = await Promise.all(startPromises);
    for (const r of results) {
      assert.equal(r.aborted, false, `Worker 屏障异常中止：${r.reason ?? 'unknown'}`);
    }
    const owners = results.filter((r) => !r.reused);
    const reusers = results.filter((r) => r.reused);

    assert.equal(owners.length, 1, `双 Worker 并发仅允许 1 个实例启动，实际为 ${owners.length}`);
    assert.equal(reusers.length, 1);
    assert.equal(results[0]!.instanceId, results[1]!.instanceId);
    assert.equal(results[0]!.port, results[1]!.port);

    // 验证唯一端口健康响应
    const client = new IpcClient({
      port: owners[0]!.port!,
      expectedInstanceId: owners[0]!.instanceId!,
      expectedProfile: 'next',
    });
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.instanceId, owners[0]!.instanceId);
  } finally {
    // 始终先释放屏障（若尚未放行则置中止标志 2），确保等待中的 Worker 立即脱离 Atomics.wait
    if (Atomics.compareExchange(barrier, 1, 0, 2) === 0) {
      Atomics.notify(barrier, 1);
    } else {
      Atomics.notify(barrier, 1);
    }
    await Promise.allSettled(
      workers.map(async (w) => {
        if (exitedWorkers.has(w)) return;
        const exitPromise = workerExitPromises.get(w)!;
        try {
          w.postMessage('shutdown');
        } catch {
          // Worker 可能已在并发窗口退出
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          exitPromise.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), WORKER_EXIT_TIMEOUT_MS);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (timedOut && !exitedWorkers.has(w)) {
          await w.terminate();
        }
      }),
    );
    await rmTempDirSafe(dir);
  }
});

test('build.ts 产物 AST 断言拦截同步 require("node:sqlite") 与 createRequire，放行动态 import("node:sqlite")', () => {
  const emptyMeta = { inputs: {}, outputs: {} };
  const sidecarRules = {
    forbiddenPackages: ['mcp', 'ui'],
    forbidAllSqlite: false,
    forbidStaticSqlite: true,
  };

  assert.throws(
    () =>
      assertNodeBundleIsolation(
        'run-sidecar.mjs',
        emptyMeta,
        "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const s = require('node:sqlite');\n",
        sidecarRules,
      ),
    /同步 require\('node:sqlite'\)/,
  );

  assert.throws(
    () =>
      assertNodeBundleIsolation(
        'run-sidecar.mjs',
        emptyMeta,
        "import { createRequire } from 'node:module';\nexport const s = createRequire(import.meta.url)('node:sqlite');\n",
        sidecarRules,
      ),
    /同步 require\('node:sqlite'\)/,
  );

  assert.throws(
    () =>
      assertNodeBundleIsolation(
        'run-mcp.mjs',
        emptyMeta,
        "const target = '@ovsr/store';\nexport async function bad() { return await import(target); }\n",
        { forbiddenPackages: ['store', 'drivers', 'sidecar', 'ui'], forbidAllSqlite: true, forbidStaticSqlite: true },
      ),
    /不可静态判定的模块加载/,
  );

  assert.throws(
    () =>
      assertNodeBundleIsolation(
        'run-sidecar.mjs',
        emptyMeta,
        "import { createRequire } from 'node:module';\nconst mod = 'node:sqlite';\nexport const s = createRequire(import.meta.url)(mod);\n",
        sidecarRules,
      ),
    /不可静态判定的模块加载/,
  );

  assert.doesNotThrow(() =>
    assertNodeBundleIsolation(
      'run-sidecar.mjs',
      emptyMeta,
      "export async function open() { return await import('node:sqlite'); }\n",
      sidecarRules,
    ),
  );
});

test('跨 profile（next vs release）严禁复用串台，且遇 ipcMajor !== 4 严禁覆写（Fail-Closed）', async () => {
  const dir = makeRealTempDir('ovsr-cross-profile-');
  const sharedDataDir = path.join(dir, 'shared-data');
  const releaseLayout = createRuntimeLayout({
    profile: 'release',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: sharedDataDir,
    tempDir: path.join(dir, 'tmp'),
  });
  const nextLayout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: sharedDataDir,
    tempDir: path.join(dir, 'tmp'),
  });

  // 1. release Sidecar 在线时，next 的 MCP 与 Sidecar 均必须以 INSTANCE_MISMATCH 拒收，严禁复用 release
  const env = createNonWorkerEnv();
  const releaseHandle = await startSidecar({ layout: releaseLayout, onExisting: 'error', env });
  try {
    const nextMcp = createMcpServer({ layout: nextLayout, env });
    await assert.rejects(
      () => nextMcp.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    const callResp = await nextMcp.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'overseer_query', arguments: { view: 'projects' } },
    });
    const callResult = callResp?.result as
      | { isError?: boolean; structuredContent?: { ok: false; error: { code: string } } }
      | undefined;
    assert.equal(callResult?.isError, true, 'next 调用不应成功复用 release Sidecar');
    assert.equal(callResult?.structuredContent?.error.code, ERROR_CODES.STALE_CONTROL);

    await assert.rejects(
      () => startSidecar({ layout: nextLayout, onExisting: 'reuse', env }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );
  } finally {
    await releaseHandle.close();
  }

  // 2. 预置 ipcMajor: 3 运行态与失效锁时，startSidecar 必须 Fail-Closed 报 SIDECAR_PROTOCOL 且不覆写磁盘
  const legacyDir = path.join(dir, 'legacy-v3-data');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyLayout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: legacyDir,
    tempDir: path.join(dir, 'tmp'),
  });
  const legacyStateContent = JSON.stringify({
    host: '127.0.0.1',
    port: 19999,
    pid: 999_999,
    instanceId: 'sc-v3-legacy',
    ipcMajor: 3,
    profile: 'next',
    version: '0.0.9',
    startedAt: '2025-01-01T00:00:00.000Z',
  });
  fs.writeFileSync(legacyLayout.runtimeStatePath, legacyStateContent, 'utf8');
  fs.writeFileSync(
    legacyLayout.lockPath,
    JSON.stringify({ pid: 999_999, instanceId: 'sc-v3-legacy', createdAt: '2025-01-01T00:00:00.000Z' }),
    'utf8',
  );

  try {
    await assert.rejects(
      () => startSidecar({ layout: legacyLayout, onExisting: 'reuse', env }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
    );
    const afterText = fs.readFileSync(legacyLayout.runtimeStatePath, 'utf8');
    assert.equal(afterText, legacyStateContent, 'Fail-Closed 拒收后严禁覆写既有 ipcMajor !== 4 运行态文件');
  } finally {
    await rmTempDirSafe(dir);
  }
});

test('MCP entry.ts stdio JSON-RPC initialize / tools/list 与进程内单飞互斥', async () => {
  const dir = makeRealTempDir('ovsr-mcp-int-');
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
  });

  const fakeEntry = path.join(dir, 'fake-sidecar.mjs');
  fs.writeFileSync(fakeEntry, '// placeholder\n', 'utf8');

  let spawnCount = 0;
  let runningHandle: Awaited<ReturnType<typeof startSidecar>> | null = null;

  const env = createNonWorkerEnv();
  const launcher = new SidecarLauncher({
    layout,
    sidecarEntryPath: fakeEntry,
    pollIntervalMs: 25,
    startTimeoutMs: 4_000,
    env,
    spawnSidecar: () => {
      spawnCount += 1;
      void startSidecar({ layout, onExisting: 'reuse', env }).then((h) => {
        runningHandle = h;
      });
    },
  });

  const server = createMcpServer({ layout, launcher, env });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  const lineSplitter = createUtf8LineSplitter((line) => {
    if (line.trim().length > 0) lines.push(line.trim());
  });
  output.on('data', (chunk: Buffer) => {
    lineSplitter.push(chunk);
  });
  output.on('end', () => {
    lineSplitter.end();
  });

  const transport = attachStdioTransport(server, input, output);
  try {
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      })}\n`,
    );
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);

    const deadline = Date.now() + 3_000;
    while (lines.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(lines.length, 2);

    const initResp = JSON.parse(lines[0]!) as {
      id: number;
      result: { serverInfo: { name: string; version: string } };
    };
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.serverInfo.name, 'overseer-next');
    assert.equal(initResp.result.serverInfo.version, OVERSEER_VERSION);

    const listResp = JSON.parse(lines[1]!) as {
      id: number;
      result: { tools: Array<{ name: string }> };
    };
    assert.equal(listResp.id, 2);
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      [...CANONICAL_TOOL_NAMES],
    );

    const runtimes = await Promise.all([
      server.ensureSidecar(),
      server.ensureSidecar(),
      server.ensureSidecar(),
      server.ensureSidecar(),
      server.ensureSidecar(),
    ]);
    assert.equal(spawnCount, 1);
    const firstId = runtimes[0]!.instanceId;
    for (const rt of runtimes) {
      assert.equal(rt.instanceId, firstId);
    }
  } finally {
    transport.close();
    lineSplitter.end();
    if (runningHandle) {
      await (runningHandle as Awaited<ReturnType<typeof startSidecar>>).close();
    }
    await rmTempDirSafe(dir);
  }
});
