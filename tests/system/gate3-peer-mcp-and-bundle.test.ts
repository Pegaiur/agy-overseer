// tests/system/gate3-peer-mcp-and-bundle.test.ts — Gate 3 系统测试：真实 --mode=peer 子进程（含仓外零 node_modules 静包）与父停级联取消

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IpcClient, createRuntimeLayout, readRuntimeState } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver, type FakeRunController } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createIsolatedOfflineEnv, formatWinNodeScriptCmd } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.ts');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function createFakeAgyShimDir(baseDir: string): string {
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
const MCP_BIN = path.join(REPO_ROOT, 'packages', 'mcp', 'src', 'bin.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function killProcessTree(proc: ChildProcess | null | undefined): void {
  if (!proc) return;
  if (proc.exitCode === null && process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3_000,
      });
    } catch {
      // 受限环境或进程已退出时继续回退直接强杀
    }
  }
  try {
    if (proc.exitCode === null) proc.kill('SIGKILL');
  } catch {
    // 进程已退出
  }
  proc.stdin?.destroy();
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  } catch {
    // Windows 句柄延迟释放兜底
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

interface JsonRpcLineClient {
  send(payload: Record<string, unknown>): void;
  waitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function createStdioJsonRpcClient(child: ChildProcessWithoutNullStreams): JsonRpcLineClient {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let partialBuf = Buffer.alloc(0);

  child.stdout.on('data', (chunk: Buffer) => {
    partialBuf = Buffer.concat([partialBuf, chunk]);
    let idx = partialBuf.indexOf(0x0a);
    while (idx !== -1) {
      const line = partialBuf.subarray(0, idx).toString('utf8').trim();
      partialBuf = partialBuf.subarray(idx + 1);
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
      idx = partialBuf.indexOf(0x0a);
    }
  });

  return {
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse(id, timeoutMs = 15_000) {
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
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // 忽略
            }
            resolve();
          }, 1_500);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

async function waitForRuntimeReady(runtimePath: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = readRuntimeState(runtimePath);
      if (state) {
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
      // 等待启动
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`等待 Sidecar 运行态就绪超时：${runtimePath}`);
}

test('Gate3-System-1：仓外零 node_modules 静态包 run-mcp.mjs --mode=peer + run-sidecar.mjs 无死锁直连 /v1/peer-ask', async () => {
  const bundleDir = makeTempDir('ovsr-g3-bundle-');
  const dataDir = path.join(bundleDir, 'plugin-data');
  const repoDir = path.join(bundleDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  // 在仓外独立目录产出静态包（无 node_modules）
  execFileSync(process.execPath, [BUILD_SCRIPT, '--profile=next', `--out-dir=${bundleDir}`], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
  assert.equal(fs.existsSync(path.join(bundleDir, 'node_modules')), false);

  const sidecarBundle = path.join(bundleDir, 'runtime', 'run-sidecar.mjs');
  const mcpBundle = path.join(bundleDir, 'runtime', 'run-mcp.mjs');
  assert.ok(fs.existsSync(sidecarBundle));
  assert.ok(fs.existsSync(mcpBundle));

  // 准备真实 PATH agy 包装器，让仓外静包 run-sidecar.mjs 通过 agy-acp 注入仓外 run-mcp.mjs --mode=peer 完成真实双向问答
  const binDir = createFakeAgyShimDir(bundleDir);
  const scenarioFile = path.join(bundleDir, 'acp-scenario.json');
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      promptMode: 'inline_peer_ask',
      peerAskTarget: 'a2',
      peerAskQuestion: '仓外双静包真实轮内问询',
      childReplyText: 'BUNDLED_DUAL_LIVE_ANSWER_99',
    }),
    'utf8',
  );
  const offlineEnv = createIsolatedOfflineEnv({
    rootDir: bundleDir,
    extraBinDirs: [binDir],
    overrides: { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile },
  });
  const sidecarEnv = offlineEnv.env;
  const sidecarProc = spawn(
    process.execPath,
    [sidecarBundle, '--profile=next', `--plugin-data=${dataDir}`],
    {
      cwd: bundleDir,
      env: sidecarEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let peerProc: ChildProcessWithoutNullStreams | null = null;
  let peerClient: JsonRpcLineClient | null = null;

  try {
    const runtime = await waitForRuntimeReady(path.join(dataDir, 'sidecar-runtime.json'));
    const ipc = new IpcClient({
      host: runtime.host,
      port: runtime.port,
      expectedInstanceId: runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 10_000,
    });

    // 启动一个 consult(inline) Case，但让 m1 保持在途（800ms 延迟），期间用真实仓外 run-mcp.mjs --mode=peer 测试单工具暴露与拒绝无凭据
    const peerBadProc = spawn(
      process.execPath,
      [
        mcpBundle,
        '--mode=peer',
        '--profile=next',
        '--parent-run-id=run-fake-parent',
        '--token=invalid-token',
        `--port=${runtime.port}`,
        `--instance-id=${runtime.instanceId}`,
      ],
      {
        cwd: bundleDir,
        // 刻意带 AGY_OVERSEER_WORKER_ROLE=acp 证明 --mode=peer 正常服务于 Worker 子进程而不被误杀
        env: { ...offlineEnv.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    peerProc = peerBadProc;
    peerClient = createStdioJsonRpcClient(peerBadProc);

    peerClient.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initRes = await peerClient.waitResponse(1);
    assert.equal(
      ((initRes['result'] as { serverInfo?: { name?: string } })?.serverInfo?.name),
      'ovsr-peer',
    );

    peerClient.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await peerClient.waitResponse(2);
    const tools = (listRes['result'] as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ['ask_peer'],
      '--mode=peer 必须仅暴露单工具 ask_peer',
    );

    // 调用无效 token 应直连 Sidecar 并收到业务错误（且绝不自行拉起新 Sidecar）
    peerClient.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ask_peer', arguments: { to: 'm2', question: 'ping?' } },
    });
    const errRes = await peerClient.waitResponse(3);
    const sc = (errRes['result'] as { structuredContent: { ok: boolean; error: { reason?: string } } }).structuredContent;
    assert.equal(sc.ok, false);
    assert.equal(sc.error.reason, 'PARENT_STOPPED');

    // 验证仓外双静包完整真实轮内成功问答：run-sidecar.mjs -> agy-acp(a1) -> run-mcp.mjs --mode=peer -> /v1/peer-ask -> agy-acp(a2) -> 回流父报告
    const started = await ipc.request<{ ok: boolean; data: { caseId: string; runIds: string[] } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'case',
        input: {
          action: 'start',
          requestId: 'req-bundle-inline-live-1',
          template: 'salon',
          startMode: 'sequential',
          peerMode: 'inline',
          brief: 'bundle dual live inline peer test',
          projectPath: repoDir,
          members: [
            {
              id: 'a1',
              role: 'peer',
              profile: 'agy-expert',
              adapter: 'agy-acp',
              access: 'read',
              canAsk: ['a2'],
              inlinePeer: true,
            },
            {
              id: 'a3',
              role: 'peer',
              profile: 'agy-expert',
              adapter: 'agy-acp',
              access: 'read',
            },
            {
              id: 'a2',
              role: 'advisor',
              profile: 'agy-expert',
              adapter: 'agy-acp',
              access: 'read',
            },
          ],
        },
      },
    });
    assert.equal(started.body.ok, true, `start 失败：${JSON.stringify(started.body)}`);
    assert.equal(started.body.data.runIds.length, 1);

    const deadline = Date.now() + 15_000;
    let parentRunArtifact = '';
    let childRunFound = false;
    while (Date.now() < deadline) {
      const detail = await ipc.request<{
        ok: boolean;
        data: {
          runs: Array<{ runId: string; memberId: string; status: string }>;
        };
      }>({
        method: 'POST',
        path: '/v1/call',
        isWrite: false,
        body: { op: 'query', input: { view: 'case_detail', caseId: started.body.data.caseId, detail: 'full' } },
      });
      const parentRun = detail.body.data.runs.find((r) => r.runId === started.body.data.runIds[0]);
      if (detail.body.data.runs.some((r) => r.memberId === 'a2')) childRunFound = true;
      if (parentRun?.status === 'completed') {
        const art = await ipc.request<{ ok: boolean; data: { content: string | null } }>({
          method: 'POST',
          path: '/v1/call',
          isWrite: false,
          body: { op: 'query', input: { view: 'artifact', runId: parentRun.runId } },
        });
        parentRunArtifact = art.body.data.content ?? '';
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(childRunFound, true, '仓外 run-sidecar.mjs 必须实际拉起轮内子 Run a2');
    assert.ok(
      parentRunArtifact.includes('INLINE_PEER_OK::BUNDLED_DUAL_LIVE_ANSWER_99'),
      `父 Run 报告必须包含经仓外双静包实测返回的同伴答案，实得：${parentRunArtifact}`,
    );
  } finally {
    if (peerClient) await peerClient.close();
    killProcessTree(peerProc);
    killProcessTree(sidecarProc);
    await new Promise((r) => setTimeout(r, 150));
    cleanupTempDir(bundleDir);
  }
});

test('Gate3-System-2：真实 --mode=peer 子进程无死锁问答（含 64KiB 截断披露）与父停实时级联取消返回 PARENT_STOPPED', async () => {
  const root = makeTempDir('ovsr-g3-peer-live-');
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(repoDir, { recursive: true });

  const layout = createRuntimeLayout({ profile: 'next', rootDir: REPO_ROOT, pluginDataDir: dataDir });
  const offlineEnv2 = createIsolatedOfflineEnv({ rootDir: root });
  const env = offlineEnv2.env;

  const controllers = new Map<string, FakeRunController>();
  let childMode: 'fast_large' | 'hang_for_cascade' = 'fast_large';

  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', inlinePeer: true },
    onStart: async (ctrl, ctx) => {
      controllers.set(ctx.runId, ctrl);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();

      // 子 Run（m2）：根据测试阶段返回 >64KiB 含多字节 UTF-8 答复或挂起等待父停级联取消
      if (ctx.memberId === 'm2') {
        if (childMode === 'fast_large') {
          const bigReply = `${'汉'.repeat(21_845)}尾段续读内容_TAIL`;
          setTimeout(() => {
            ctrl.complete({ reportText: bigReply });
          }, 30);
        }
        // hang_for_cascade 时保持运行，等待父 Run 触发 stop 级联中断
      }
    },
  });
  const registry = new DriverRegistry().registerAdapter(driver);
  const sidecar = await startSidecar({ layout, env, driverRegistry: registry });

  let peerClient: JsonRpcLineClient | null = null;
  let peerProc: ChildProcessWithoutNullStreams | null = null;
  let peerBundleDir: string | null = null;

  try {
    const ipc = new IpcClient({
      host: sidecar.runtime.host,
      port: sidecar.runtime.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 10_000,
    });

    // 启动 review_loop（peerMode='inline'），m1 挂起执行中，通过注入给 m1 的真实 --mode=peer 参数拉起子进程
    const startRes = await ipc.request<{ ok: boolean; data: { caseId: string; runIds: string[] } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'case',
        input: {
          action: 'start',
          requestId: 'req-inline-sys-1',
          template: 'review_loop',
          brief: 'inline peer live & cascade stop',
          projectPath: repoDir,
          peerMode: 'inline',
          maxRuns: 10,
          members: [
            { id: 'm1', role: 'author', profile: 'fake', adapter: 'fake', access: 'write', inlinePeer: true, canAsk: ['m2'] },
            { id: 'm2', role: 'advisor', profile: 'fake', adapter: 'fake', access: 'read' },
            { id: 'rev', role: 'reviewer', profile: 'fake', adapter: 'fake', access: 'read' },
          ],
        },
      },
    });
    assert.equal(startRes.body.ok, true);
    const parentRunId = startRes.body.data.runIds[0]!;
    await waitUntil(() => controllers.has(parentRunId));

    const parentCtrl = controllers.get(parentRunId)!;
    // 验证 Sidecar 已自动注入 ovsr-peer MCP Server 与窄权限放行规则
    assert.ok(Array.isArray(parentCtrl.context.mcpServers) && parentCtrl.context.mcpServers.length === 1);
    assert.equal(parentCtrl.context.peerToolApproval?.serverName, 'ovsr-peer');
    assert.equal(parentCtrl.context.peerToolApproval?.toolName, 'ask_peer');
    assert.deepEqual(parentCtrl.context.peerToolApproval?.allowedTargets, ['m2']);

    // 验证 execution.inlinePeerActive === true 已持久化
    const parentDetail = sidecar.store!.queryRunDetail(parentRunId, 'internal_gather')!;
    assert.equal(parentDetail.execution['inlinePeerActive'], true);

    const token = sidecar.engine!.getPeerTokenForTest(parentRunId)!;
    assert.ok(token && token.length >= 16);

    // 在仓外零 node_modules 目录产出 run-mcp.mjs，并用真实静态包执行 --mode=peer 端到端无死锁问答与父停级联！
    peerBundleDir = makeTempDir('ovsr-g3-peer-bundle-');
    execFileSync(process.execPath, [BUILD_SCRIPT, '--profile=next', `--out-dir=${peerBundleDir}`], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    assert.equal(fs.existsSync(path.join(peerBundleDir, 'node_modules')), false);
    const peerMcpBundle = path.join(peerBundleDir, 'runtime', 'run-mcp.mjs');

    peerProc = spawn(
      process.execPath,
      [
        peerMcpBundle,
        '--mode=peer',
        '--profile=next',
        `--parent-run-id=${parentRunId}`,
        `--token=${token}`,
        `--port=${sidecar.runtime.port}`,
        `--instance-id=${sidecar.runtime.instanceId}`,
      ],
      {
        cwd: peerBundleDir,
        env: { ...offlineEnv2.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    peerClient = createStdioJsonRpcClient(peerProc);
    peerClient.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await peerClient.waitResponse(1);

    // 1. 正常轮内 ask_peer：完全脱离父队列无死锁返回答复 + 超 64 KiB 截断披露 + 仅扣 1 预算且无 returnHold
    peerClient.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'ask_peer',
        arguments: { to: 'm2', question: 'give me large analysis', refs: ['src/app.ts'] },
      },
    });
    const ask1Res = await peerClient.waitResponse(2);
    const ask1Data = (
      ask1Res['result'] as {
        structuredContent: {
          ok: boolean;
          data: {
            askPostId: number;
            childRunId: string;
            replyPostId: number;
            from: string;
            status: string;
            reply: string;
            truncated?: boolean;
            totalBytes?: number;
            readHint?: { view: string; runId: string; postId?: unknown; offset: number };
          };
        };
      }
    ).structuredContent;

    assert.equal(ask1Data.ok, true);
    assert.equal(ask1Data.data.from, 'm2');
    assert.equal(ask1Data.data.status, 'completed');
    assert.equal(ask1Data.data.truncated, true);
    assert.ok((ask1Data.data.totalBytes ?? 0) > 65536);
    const actualClippedBytes = Buffer.byteLength(ask1Data.data.reply, 'utf8');
    assert.ok(actualClippedBytes <= 65536);
    assert.equal(ask1Data.data.readHint?.offset, actualClippedBytes, '多字节 UTF-8 截断 offset 必须等于实际截断字节数');
    assert.equal(ask1Data.data.readHint?.postId, undefined, 'readHint 不得同时输出互斥的 runId 与 postId');
    const tailArt = sidecar.store!.queryArtifactView({
      runId: ask1Data.data.readHint!.runId,
      offset: ask1Data.data.readHint!.offset,
      viewer: 'external',
    });
    assert.equal(tailArt.hidden, false);
    assert.ok(tailArt.content?.includes('尾段续读内容_TAIL'));

    const caseMid = sidecar.store!.queryCaseDetail(startRes.body.data.caseId, {
      viewer: 'internal_gather',
      limit: 500,
    })!;
    assert.deepEqual(caseMid.returnHolds, {}, '轮内 peer-ask 严禁产生 returnHold');
    assert.equal(caseMid.remainingRuns, 8, '10 - m1(1) - inline child(1) = 8');
    const inlineAskPost = caseMid.posts.find((p) => p.id === ask1Data.data.askPostId)!;
    assert.equal(inlineAskPost.sourceRunId, null, '轮内 ask 帖 sourceRunId 必须为 null');
    assert.equal(inlineAskPost.payload['parentRunId'], parentRunId);
    assert.equal(inlineAskPost.payload['inlineSeq'], 1);

    // 2. 父停级联：发起第二个在途 ask_peer（m2 挂起），立即对父 Run 发起 stop -> 等待者即刻收 PARENT_STOPPED，在途子 Run 被级联取消！
    childMode = 'hang_for_cascade';
    const prevRunCount = controllers.size;
    peerClient.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'ask_peer',
        arguments: { to: 'm2', question: 'long running query to be cascaded' },
      },
    });
    await waitUntil(() => controllers.size > prevRunCount);
    const hangingChildCtrl = [...controllers.values()].find(
      (c) => c.context.memberId === 'm2' && !c.settled,
    )!;
    assert.ok(hangingChildCtrl);

    const pendingAsk2Promise = peerClient.waitResponse(3, 8_000);

    // 对父 Run 发起 overseer_stop
    await ipc.request({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'stop',
        input: { requestId: 'req-inline-stop-parent', runId: parentRunId, reason: 'user_cancelled' },
      },
    });

    const ask2Res = await pendingAsk2Promise;
    const ask2Sc = (
      ask2Res['result'] as { structuredContent: { ok: boolean; error: { reason?: string } } }
    ).structuredContent;
    assert.equal(ask2Sc.ok, false);
    assert.equal(ask2Sc.error.reason, 'PARENT_STOPPED');

    await waitUntil(() => hangingChildCtrl.settled);
    assert.ok(hangingChildCtrl.stopCalls.length >= 1, '在途轮内子 Run 必须被级联中断');
    const childFinal = sidecar.store!.queryRunStatus(hangingChildCtrl.runId, 'internal_gather')!;
    assert.equal(childFinal.status, 'cancelled');
    void MCP_BIN;
  } finally {
    if (peerClient) await peerClient.close();
    killProcessTree(peerProc);
    await sidecar.close();
    if (peerBundleDir) cleanupTempDir(peerBundleDir);
    cleanupTempDir(root);
  }
});
