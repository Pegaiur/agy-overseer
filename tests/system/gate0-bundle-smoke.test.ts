// tests/system/gate0-bundle-smoke.test.ts — Gate 0 端到端静态包冒烟：仓外零 node_modules 启动 run-mcp.mjs / run-sidecar.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES, HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import { IpcClient, readRuntimeState } from '@ovsr/platform';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.ts');

interface JsonRpcLineClient {
  send(payload: Record<string, unknown>): void;
  waitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function createStdioJsonRpcClient(child: ChildProcessWithoutNullStreams): JsonRpcLineClient {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let partial = '';

  child.stdout.on('data', (chunk: Buffer) => {
    partial += chunk.toString('utf8');
    let idx = partial.indexOf('\n');
    while (idx !== -1) {
      const line = partial.slice(0, idx).trim();
      partial = partial.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const id = parsed['id'];
        if (typeof id === 'number') {
          const waiter = waiters.get(id);
          if (waiter) {
            waiters.delete(id);
            waiter(parsed);
          } else {
            responses.set(id, parsed);
          }
        }
      }
      idx = partial.indexOf('\n');
    }
  });

  return {
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse(id, timeoutMs = 8_000) {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`等待 JSON-RPC 响应 id=${id} 超时（${timeoutMs}ms）。`));
        }, timeoutMs);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    async close() {
      if (!child.killed && child.exitCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill();
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

function killPidBestEffort(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // 进程已退出
  }
}

test('仓外零 node_modules 临时目录运行打包后的 run-mcp.mjs 与 run-sidecar.mjs 完整闭环', async () => {
  const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-gate0-bundle-'));
  const pluginDataDir = path.join(bundleRoot, 'plugin-data');
  let sidecarPid: number | undefined;
  let mcpChild: ChildProcessWithoutNullStreams | undefined;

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
    const rpc = createStdioJsonRpcClient(mcpChild);

    try {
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

      // 5. 二次拉起 run-sidecar.mjs 指向同一数据目录：检测到健康实例后直接退出且无双启动
      const secondExit = await new Promise<number | null>((resolve, reject) => {
        const dup = spawn(
          process.execPath,
          [runSidecarPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
          { cwd: bundleRoot, stdio: 'ignore', env: cleanEnv },
        );
        dup.once('error', reject);
        dup.once('exit', (code) => resolve(code));
      });
      assert.equal(secondExit, 0);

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
      await rpc.close();
    }
  } finally {
    killPidBestEffort(sidecarPid);
    // 等待子进程释放文件句柄后再清理临时目录（Windows 下避免 EBUSY）
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('scripts/build.ts 支持 --profile=release 并注入 release 身份到独立临时目录', () => {
  const releaseOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-gate0-release-'));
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
    fs.rmSync(releaseOut, { recursive: true, force: true });
  }
});

test('同目录共存 packages/sidecar/src/bin.ts 与 runtime/run-sidecar.mjs 时，run-mcp.mjs 强制保持 bundle 模式', async () => {
  const mixedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-gate0-mixed-'));
  const pluginDataDir = path.join(mixedRoot, 'plugin-data');
  let sidecarPid: number | undefined;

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
    const mcpChild = spawn(
      process.execPath,
      [runMcpPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: mixedRoot, stdio: ['pipe', 'pipe', 'pipe'], env: mixedOfflineEnv.env },
    );
    const rpc = createStdioJsonRpcClient(mcpChild);

    try {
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
      await rpc.close();
    }
  } finally {
    killPidBestEffort(sidecarPid);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.rmSync(mixedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
