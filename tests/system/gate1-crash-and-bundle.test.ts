// tests/system/gate1-crash-and-bundle.test.ts — Gate 1 系统测试：真实 Sidecar 进程强杀崩溃恢复 + 仓外零 node_modules 静包全闭环

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import {
  IpcClient,
  readDoneSignal,
  readRuntimeState,
} from '@ovsr/platform';
import {
  createIsolatedOfflineEnv,
  createIsolatedRuntimeLayout,
  formatWinNodeScriptCmd,
} from '../support/test-env.ts';
import { makeRealTempDir } from '../support/test-fs.ts';
import {
  createStdioJsonRpcClient,
  killAndWaitChild,
  runTeardown,
  stopDetachedSidecarByDataDir,
  type StdioJsonRpcClient,
} from '../support/test-process.ts';
import { waitUntil } from '../support/test-wait.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.ts');
const SIDECAR_BIN = path.join(REPO_ROOT, 'packages', 'sidecar', 'src', 'bin.ts');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return binDir;
}

async function waitForRuntimeFile(
  runtimePath: string,
  prevInstanceId?: string,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = readRuntimeState(runtimePath);
      if (state && state.instanceId !== prevInstanceId) {
        const client = new IpcClient({
          host: state.host,
          port: state.port,
          expectedInstanceId: state.instanceId,
          expectedProfile: state.profile,
          timeoutMs: 1_000,
        });
        const health = await client.health();
        if (health.ok) return state;
      }
    } catch {
      // 等待进程就绪
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`等待 Sidecar 运行态就绪超时：${runtimePath}`);
}

test('Gate 1 接缝 4：真实 Sidecar 进程强杀 -> 重启 recover() 落 unknown/handle_lost、保留占位、补发 pendingWakes、仅经 release 释放', async () => {
  const dir = makeRealTempDir('ovsr-gate1-crash-');
  const dataDir = path.join(dir, 'data');
  const workspaceDir = path.join(dir, 'repo');
  const tempDir = path.join(dir, 'tmp');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  const binDir = createFakeAgyBinDir(dir);
  const offlineEnv1 = createIsolatedOfflineEnv({
    rootDir: dir,
    extraBinDirs: [binDir],
    overrides: {
      OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptMode: 'hang_cancel_ok' }),
      TEMP: tempDir,
      TMP: tempDir,
    },
  });
  const baseEnv = offlineEnv1.env;

  const layout = createIsolatedRuntimeLayout(offlineEnv1, {
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: dataDir,
  });

  let proc1: ChildProcess | undefined;
  let proc2: ChildProcess | undefined;

  try {
    // 1. 启动第一个真实 Sidecar 子进程（挂起模式 FakeDriver）
    proc1 = spawn(
      process.execPath,
      [SIDECAR_BIN, '--profile=next', `--plugin-data=${dataDir}`, '--idle-timeout-ms=0'],
      { cwd: REPO_ROOT, env: baseEnv, stdio: 'ignore' },
    );
    const rt1 = await waitForRuntimeFile(layout.runtimeStatePath);

    const client1 = new IpcClient({
      host: rt1.host,
      port: rt1.port,
      expectedInstanceId: rt1.instanceId,
      expectedProfile: 'next',
    });

    // 派发带写锁 + sessionKey + memoryKey 的挂起 Run
    const disp = await client1.request<{
      ok: boolean;
      data: { caseId: string; runId: string; waitId: string };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-crash-write',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'running before crash',
          projectPath: workspaceDir,
          sessionKey: 'sess-crash-1',
          memoryKey: 'mem-crash-1',
        },
      },
    });
    assert.equal(disp.statusCode, 200);
    const { caseId, runId, waitId } = disp.body.data;

    // 硬断言 Run 进入 running 态后再模拟强杀崩溃
    await waitUntil(
      async () => {
        const st = await client1.request<{ ok: boolean; data: { status: string } }>({
          method: 'POST',
          path: '/v1/call',
          body: { op: 'query', input: { view: 'status', runId } },
        });
        return st.body.data.status === 'running';
      },
      { timeoutMs: 4_000, intervalMs: 25, label: `等待 Run ${runId} 进入 running 态` },
    );

    // 2. 强杀第一个 Sidecar 进程（模拟崩溃，内核自动回收排他互斥锁）
    await killAndWaitChild(proc1, { label: '模拟崩溃强杀 proc1' });

    // 3. 重启第二个真实 Sidecar 子进程（先 recover 再发布 IPC，发布后补发 pendingWakes）
    const env2 = {
      ...baseEnv,
      OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptMode: 'complete', promptReplyText: 'after-release-ok' }),
    };
    proc2 = spawn(
      process.execPath,
      [SIDECAR_BIN, '--profile=next', `--plugin-data=${dataDir}`, '--idle-timeout-ms=0'],
      { cwd: REPO_ROOT, env: env2, stdio: 'ignore' },
    );
    const rt2 = await waitForRuntimeFile(layout.runtimeStatePath, rt1.instanceId);
    assert.notEqual(rt2.instanceId, rt1.instanceId);

    const client2 = new IpcClient({
      host: rt2.host,
      port: rt2.port,
      expectedInstanceId: rt2.instanceId,
      expectedProfile: 'next',
    });

    // 4. 校验 Run 落 unknown / handle_lost、Case 落 waiting/fault、.done 两级信号已补发
    const runAfter = await client2.request<{
      ok: boolean;
      data: { status: string; reason: string; isUnresolvedUnknown: boolean };
    }>({
      method: 'POST',
      path: '/v1/call',
      body: { op: 'query', input: { view: 'status', runId } },
    });
    assert.equal(runAfter.body.data.status, 'unknown');
    assert.equal(runAfter.body.data.reason, 'handle_lost');
    assert.equal(runAfter.body.data.isUnresolvedUnknown, true);

    const caseAfter = await client2.request<{
      ok: boolean;
      data: { state: string; unresolvedRunIds: string[]; exit: { exitClass: string } };
    }>({
      method: 'POST',
      path: '/v1/call',
      body: { op: 'query', input: { view: 'case_status', caseId } },
    });
    assert.equal(caseAfter.body.data.state, 'waiting');
    assert.deepEqual(caseAfter.body.data.unresolvedRunIds, [runId]);
    assert.equal(caseAfter.body.data.exit.exitClass, 'fault');

    // 等待重启后后台异步补发两级 pendingWakes .done 信号（Run 级 unknown + 段级 standby）
    await waitUntil(
      () =>
        readDoneSignal(layout.signalsDir, runId)?.status === 'unknown' &&
        readDoneSignal(layout.signalsDir, waitId)?.status === 'standby',
      { timeoutMs: 4_000, intervalMs: 25, label: `等待重启补发 ${runId}/${waitId} .done 信号` },
    );
    const sigRun = readDoneSignal(layout.signalsDir, runId);
    const sigCase = readDoneSignal(layout.signalsDir, waitId);
    assert.equal(sigRun?.status, 'unknown');
    assert.equal(sigCase?.status, 'standby');

    // 5. 保留写锁 / sessionKey / memoryKey 占位：同检出写或同键均报 BUSY
    const blockedWrite = await client2.request<{ ok: boolean; error: { code: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-after-crash-busy',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'blocked by unknown lock',
          projectPath: workspaceDir,
        },
      },
    });
    assert.equal(blockedWrite.statusCode, 409);
    assert.equal(blockedWrite.body.error.code, ERROR_CODES.BUSY);

    const blockedSess = await client2.request<{ ok: boolean; error: { code: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-after-crash-sess',
          adapter: 'agy-acp',
          purpose: 'consult',
          brief: 'blocked by sessionKey',
          projectPath: workspaceDir,
          sessionKey: 'sess-crash-1',
        },
      },
    });
    assert.equal(blockedSess.statusCode, 409);
    assert.equal(blockedSess.body.error.code, ERROR_CODES.BUSY);

    // 6. 仅经 dispatch(release) 显式清除占位并闭案后，同检出写与 sessionKey 恢复可用
    const rel = await client2.request<{
      ok: boolean;
      data: { accepted: boolean; unresolvedRunIds: string[] };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: { action: 'release', requestId: 'req-release-1', runId },
      },
    });
    assert.equal(rel.statusCode, 200);
    assert.deepEqual(rel.body.data.unresolvedRunIds, []);

    const cls = await client2.request<{ ok: boolean; data: { state: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: { action: 'retire', requestId: 'req-close-after-release', workerId: caseId },
      },
    });
    assert.equal(cls.statusCode, 200);
    assert.equal(cls.body.data.state, 'closed');

    const retryWrite = await client2.request<{ ok: boolean; data: { accepted: boolean } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-after-release-ok',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'succeeds after release',
          projectPath: workspaceDir,
          sessionKey: 'sess-crash-1',
          memoryKey: 'mem-crash-1',
        },
      },
    });
    assert.equal(retryWrite.statusCode, 200);
    assert.equal(retryWrite.body.data.accepted, true);
  } finally {
    await runTeardown({
      stopProcesses: [
        () => killAndWaitChild(proc1, { label: '清理 proc1' }),
        () => killAndWaitChild(proc2, { label: '清理 proc2' }),
      ],
      removeDirs: [dir],
    });
  }
});

test('Gate 1 接缝 8：静态打包产物仓外零 node_modules 启动跑通 dispatch -> query -> wait 闭环', async () => {
  const bundleRoot = makeRealTempDir('ovsr-gate1-bundle-');
  const pluginDataDir = path.join(bundleRoot, 'plugin-data');
  const workspaceDir = path.join(bundleRoot, 'sample-repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  let sidecarPid: number | undefined;
  let mcpChild: ChildProcessWithoutNullStreams | undefined;
  let rpc: StdioJsonRpcClient | undefined;

  try {
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--profile=next', `--out-dir=${bundleRoot}`],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    assert.equal(fs.existsSync(path.join(bundleRoot, 'node_modules')), false);
    const runMcpPath = path.join(bundleRoot, 'runtime', 'run-mcp.mjs');
    const runSidecarPath = path.join(bundleRoot, 'runtime', 'run-sidecar.mjs');
    const mcpCode = fs.readFileSync(runMcpPath, 'utf8');
    const sidecarCode = fs.readFileSync(runSidecarPath, 'utf8');
    assert.equal(mcpCode.includes('node:sqlite'), false, 'run-mcp.mjs 严禁包含 node:sqlite');
    assert.equal(
      /^\s*import\s+.*['"]node:sqlite['"]/m.test(sidecarCode),
      false,
      'run-sidecar.mjs 严禁静态导入 node:sqlite',
    );

    const binDir = createFakeAgyBinDir(bundleRoot);
    const offlineEnv = createIsolatedOfflineEnv({
      rootDir: bundleRoot,
      extraBinDirs: [binDir],
      overrides: {
        OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptMode: 'complete', promptReplyText: 'gate1-bundle-ok' }),
      },
    });
    const mcpEnv = offlineEnv.env;
    mcpChild = spawn(
      process.execPath,
      [runMcpPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: bundleRoot, stdio: ['pipe', 'pipe', 'pipe'], env: mcpEnv },
    );
    rpc = createStdioJsonRpcClient(mcpChild, { defaultTimeoutMs: 10_000 });

    rpc.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    });
    await rpc.waitResponse(1);

    // dispatch
    rpc.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'overseer_dispatch',
        arguments: {
          requestId: 'req-bundle-e2e-1',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'gate1 static bundle e2e',
          projectPath: workspaceDir,
        },
      },
    });
    const dispResp = (await rpc.waitResponse(2, 10_000)) as {
      result: {
        structuredContent: {
          ok: boolean;
          data: { caseId: string; runId: string; waitId: string };
        };
      };
    };
    assert.equal(dispResp.result.structuredContent.ok, true);
    const { caseId, runId, waitId } = dispResp.result.structuredContent.data;

    const state = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
    assert.ok(state);
    assert.equal(state.ipcMajor, IPC_MAJOR);
    sidecarPid = state.pid;

    // wait（外层 RPC 超时 >= timeoutSec * 1000 + 10_000ms 余量）
    const waitResp = (await rpc.callToolRaw(
      3,
      'overseer_wait',
      {
        targets: [
          { kind: 'run', runId },
          { kind: 'case', caseId, waitId },
        ],
        mode: 'all',
        timeoutSec: 10,
      },
      20_000,
    )) as {
      result: {
        structuredContent: {
          ok: boolean;
          data: { timedOut: boolean; items: Array<{ ref: string; state: string }> };
        };
      };
    };
    assert.equal(waitResp.result.structuredContent.ok, true);
    assert.equal(waitResp.result.structuredContent.data.timedOut, false);
    assert.equal(waitResp.result.structuredContent.data.items.every((i) => i.state === 'settled'), true);

    // query
    rpc.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'overseer_query',
        arguments: { view: 'case_detail', caseId },
      },
    });
    const queryResp = (await rpc.waitResponse(4, 10_000)) as {
      result: {
        structuredContent: {
          ok: boolean;
          data: { caseId: string; state: string; runs: Array<{ runId: string; status: string }> };
        };
      };
    };
    assert.equal(queryResp.result.structuredContent.ok, true);
    assert.equal(queryResp.result.structuredContent.data.state, 'closed');
    assert.equal(queryResp.result.structuredContent.data.runs[0]?.status, 'completed');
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
      removeDirs: [bundleRoot],
    });
  }
});
