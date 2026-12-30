// tests/system/gate0-bundle-smoke.test.ts — Gate 0 端到端静态包冒烟：仓外零 node_modules 启动 run-mcp.mjs / run-sidecar.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES, HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import { IpcClient, readRuntimeState } from '@ovsr/platform';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';
import { makeRealTempDir, rmTempDirSafe } from '../support/test-fs.ts';
import {
  createStdioJsonRpcClient,
  killAndWaitChild,
  runTeardown,
  stopDetachedSidecarByDataDir,
  waitForChildExit,
  type StdioJsonRpcClient,
} from '../support/test-process.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.ts');

test('仓外零 node_modules 临时目录运行打包后的 run-mcp.mjs 与 run-sidecar.mjs 完整闭环', async () => {
  const bundleRoot = makeRealTempDir('ovsr-gate0-bundle-');
  const pluginDataDir = path.join(bundleRoot, 'plugin-data');
  let sidecarPid: number | undefined;
  let mcpChild: ChildProcessWithoutNullStreams | undefined;
  let rpc: StdioJsonRpcClient | undefined;
  let dupChild: ChildProcess | undefined;

  try {
    // 1. 仅用 scripts/build.ts 输出静态包到仓外临时目录（无任何 node_modules）
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--profile=next', `--out-dir=${bundleRoot}`],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    assert.equal(fs.existsSync(path.join(bundleRoot, 'node_modules')), false);

    const runMcpPath = path.join(bundleRoot, 'runtime', 'run-mcp.mjs');
    const runSidecarPath = path.join(bundleRoot, 'runtime', 'run-sidecar.mjs');
    const boardHtmlPath = path.join(bundleRoot, 'dist', 'board.html');
    assert.ok(fs.existsSync(runMcpPath));
    assert.ok(fs.existsSync(runSidecarPath));
    assert.ok(fs.existsSync(boardHtmlPath));

    // 2. 校验 board.html 纯度、React 19 生产态与体积
    const boardHtml = fs.readFileSync(boardHtmlPath, 'utf8');
    assert.ok(Buffer.byteLength(boardHtml, 'utf8') < 10 * 1024 * 1024);
    assert.equal(/['"`]node:[a-z0-9_/-]+/i.test(boardHtml), false);
    assert.equal(boardHtml.includes('outerHTML'), false);
    assert.equal(boardHtml.includes('insertAdjacentHTML'), false);
    assert.equal(boardHtml.includes('.development.js'), false);
    assert.ok(boardHtml.includes('react19'));
    for (const tool of HOST_ONLY_TOOL_NAMES) {
      assert.equal(boardHtml.includes(tool), false, `board.html 不得包含 ${tool}`);
    }

    // 3. 在仓外零 node_modules 目录启动打包后的 run-mcp.mjs
    const offlineEnv = createIsolatedOfflineEnv({ rootDir: bundleRoot, includeGit: false });
    const cleanEnv = offlineEnv.env;
    mcpChild = spawn(
      process.execPath,
      [runMcpPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: bundleRoot, stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv },
    );
    rpc = createStdioJsonRpcClient(mcpChild, { defaultTimeoutMs: 8_000 });

    rpc.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    const initResp = (await rpc.waitResponse(1)) as {
      result: { serverInfo: { name: string; version: string } };
    };
    assert.equal(initResp.result.serverInfo.name, 'overseer-next');
    assert.equal(initResp.result.serverInfo.version, OVERSEER_VERSION);

    rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    rpc.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listResp = (await rpc.waitResponse(2)) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      [...CANONICAL_TOOL_NAMES],
    );

    // 4. 并发两次工具调用触发 run-mcp.mjs 单飞懒启同级 run-sidecar.mjs
    rpc.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'overseer_query', arguments: { view: 'projects' } },
    });
    rpc.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'overseer_query', arguments: { view: 'list' } },
    });

    const [callA, callB] = (await Promise.all([
      rpc.waitResponse(3, 10_000),
      rpc.waitResponse(4, 10_000),
    ])) as Array<{
      result: {
        structuredContent: {
          ok: boolean;
          data: { projects?: unknown[]; runs?: unknown[] };
        };
        content: Array<{ text: string }>;
      };
    }>;

    assert.equal(callA.result.structuredContent.ok, true);
    assert.equal(callB.result.structuredContent.ok, true);
    assert.ok(Array.isArray(callA.result.structuredContent.data.projects));
    assert.ok(Array.isArray(callB.result.structuredContent.data.runs));

    const stateAfterStart = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
    assert.ok(stateAfterStart);
    assert.equal(stateAfterStart.ipcMajor, IPC_MAJOR);
    assert.equal(stateAfterStart.profile, 'next');
    sidecarPid = stateAfterStart.pid;

    // 5. 二次拉起 run-sidecar.mjs 指向同一数据目录：检测到健康实例后有界退出且无双启动
    dupChild = spawn(
      process.execPath,
      [runSidecarPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: bundleRoot, stdio: 'ignore', env: cleanEnv },
    );
    let dupSpawnError: Error | undefined;
    const onDupError = (err: Error) => {
      dupSpawnError = err;
    };
    dupChild.once('error', onDupError);
    let dupExit;
    try {
      dupExit = await waitForChildExit(dupChild, 10_000, {
        kind: 'business',
        label: '等待二次拉起的 run-sidecar.mjs 检测到健康实例并退出',
      });
    } finally {
      dupChild.off('error', onDupError);
    }
    if (dupSpawnError) throw dupSpawnError;
    assert.equal(dupExit.exitCode, 0);
    assert.equal(dupExit.signalCode, null);

    const state = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
    assert.ok(state);
    assert.equal(state.pid, sidecarPid);
    assert.equal(state.instanceId, stateAfterStart.instanceId);

    // 6. 错 instanceId 请求运行中的静态包 Sidecar 被拒收
    const wrongClient = new IpcClient({
      host: state.host,
      port: state.port,
      expectedInstanceId: 'sc-fake-mismatch',
    });
    await assert.rejects(
      () => wrongClient.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );
  } finally {
    const preStopTasks: Array<() => Promise<unknown>> = [];
    if (rpc) {
      const activeRpc = rpc;
      preStopTasks.push(() => activeRpc.close());
    } else if (mcpChild) {
      const activeMcp = mcpChild;
      preStopTasks.push(() => killAndWaitChild(activeMcp));
    }
    if (dupChild) {
      const activeDup = dupChild;
      preStopTasks.push(() => killAndWaitChild(activeDup));
    }
    const preStopResults = await Promise.allSettled(
      preStopTasks.map((fn) => Promise.resolve().then(() => fn())),
    );
    const preStopFailures = preStopResults
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => () => Promise.reject(r.reason));

    await runTeardown({
      stopProcesses: [
        ...preStopFailures,
        () =>
          stopDetachedSidecarByDataDir(pluginDataDir, {
            knownPid: sidecarPid,
            lazyStartAttempted: rpc?.hasSentToolCall() ?? false,
          }),
      ],
      removeDirs: [bundleRoot],
    });
  }
});

test('scripts/build.ts 支持 --profile=release 并注入 release 身份到独立临时目录', async () => {
  const releaseOut = makeRealTempDir('ovsr-gate0-release-');
  try {
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--profile=release', `--out-dir=${releaseOut}`],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const html = fs.readFileSync(path.join(releaseOut, 'dist', 'board.html'), 'utf8');
    assert.ok(html.includes('data-profile="release"'));
    assert.ok(html.includes('ui://agy-overseer/board.html'));
  } finally {
    await rmTempDirSafe(releaseOut);
  }
});

test('同目录共存 packages/sidecar/src/bin.ts 与 runtime/run-sidecar.mjs 时，run-mcp.mjs 强制保持 bundle 模式', async () => {
  const mixedRoot = makeRealTempDir('ovsr-gate0-mixed-');
  const pluginDataDir = path.join(mixedRoot, 'plugin-data');
  let sidecarPid: number | undefined;
  let mcpChild: ChildProcessWithoutNullStreams | undefined;
  let rpc: StdioJsonRpcClient | undefined;

  try {
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--profile=next', `--out-dir=${mixedRoot}`],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    // 刻意放置一个一执行就会抛错的源码占位文件，验证打包产物绝不会误降级为 dev 模式
    const poisonTsPath = path.join(mixedRoot, 'packages', 'sidecar', 'src', 'bin.ts');
    fs.mkdirSync(path.dirname(poisonTsPath), { recursive: true });
    fs.writeFileSync(poisonTsPath, 'throw new Error("bundle 模式禁止拉起 .ts 源码");\n', 'utf8');

    const runMcpPath = path.join(mixedRoot, 'runtime', 'run-mcp.mjs');
    const mixedOfflineEnv = createIsolatedOfflineEnv({ rootDir: mixedRoot, includeGit: false });
    mcpChild = spawn(
      process.execPath,
      [runMcpPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: mixedRoot, stdio: ['pipe', 'pipe', 'pipe'], env: mixedOfflineEnv.env },
    );
    rpc = createStdioJsonRpcClient(mcpChild, { defaultTimeoutMs: 8_000 });

    rpc.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'overseer_query', arguments: { view: 'projects' } },
    });
    const resp = (await rpc.waitResponse(1, 10_000)) as {
      result: { structuredContent: { ok: boolean } };
    };
    assert.equal(resp.result.structuredContent.ok, true);
    const state = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
    assert.ok(state);
    assert.equal(state.ipcMajor, IPC_MAJOR);
    assert.equal(state.profile, 'next');
    sidecarPid = state.pid;
  } finally {
    const preStopFailures: Array<() => Promise<unknown>> = [];
    if (rpc) {
      try {
        await rpc.close();
      } catch (err) {
        preStopFailures.push(() => Promise.reject(err));
      }
    } else if (mcpChild) {
      try {
        await killAndWaitChild(mcpChild);
      } catch (err) {
        preStopFailures.push(() => Promise.reject(err));
      }
    }

    await runTeardown({
      stopProcesses: [
        ...preStopFailures,
        () =>
          stopDetachedSidecarByDataDir(pluginDataDir, {
            knownPid: sidecarPid,
            lazyStartAttempted: rpc?.hasSentToolCall() ?? false,
          }),
      ],
      removeDirs: [mixedRoot],
    });
  }
});
