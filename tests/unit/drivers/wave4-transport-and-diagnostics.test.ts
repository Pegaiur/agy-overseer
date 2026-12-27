// tests/unit/drivers/wave4-transport-and-diagnostics.test.ts — Wave 4 驱动中性底座解耦、Codex 回读判别联合与 Sidecar 轻量诊断环回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  IpcClient,
  createRuntimeLayout,
  spawnManagedProcess,
  type SidecarDiagnosticEntry,
} from '@ovsr/platform';
import {
  AcpRpcError,
  AcpTransport,
  JsonRpcError,
  JsonRpcTransport,
  STATIC_DRIVER_CAPABILITIES,
  performCodexReadOnlyThreadRead,
  spawnAgyProcess,
  startAcpLifecycle,
  startCodexGptSession,
  type JsonRpcTransportDiagnostic,
} from '@ovsr/drivers';
import {
  DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY,
  SidecarDiagnosticsRing,
  startSidecar,
} from '@ovsr/sidecar';
import {
  buildSettlementSignalTasks,
  flushStorePendingWakes,
} from '../../../packages/sidecar/src/engine-helpers.ts';
import type { StoreHandle } from '@ovsr/store';
import type { SignalsPort } from '@ovsr/protocol';
import { createInProcessChild } from '../../support/in-process-child.ts';
import { inspectTsFileAst } from '../../support/ts-ast.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

test('Wave 4.1：spawnManagedProcess 下沉 @ovsr/platform，非 AGY 驱动零反向依赖 agy-acp.ts，spawnAgyProcess 为薄别名', () => {
  assert.equal(spawnAgyProcess, spawnManagedProcess);

  const nonAgyFiles = [
    'packages/drivers/src/codex-gpt-connection.ts',
    'packages/drivers/src/hermes-acp.ts',
    'packages/drivers/src/worktree-git-exec.ts',
  ] as const;

  for (const rel of nonAgyFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const ast = inspectTsFileAst(rel, content, {
      forbiddenDomHtmlApis: [],
      hostOnlyToolNames: [],
    });
    assert.equal(
      ast.specifiers.some((s) => s.specifier.includes('agy-acp')),
      false,
      `${rel} 不得依赖 ./agy-acp.ts`,
    );
    assert.equal(
      ast.specifiers.some((s) => s.specifier === '@ovsr/platform'),
      true,
      `${rel} 应从 @ovsr/platform 导入 spawnManagedProcess`,
    );
  }
});

test('Wave 4.2：JsonRpcTransport 薄兼容重导出、畸形 NDJSON 限流、onResponse 同步执行与异常隔离、onRequest 同步/异步抛错捕获、回复写失败诊断', async () => {
  assert.equal(AcpTransport, JsonRpcTransport);
  assert.equal(AcpRpcError, JsonRpcError);

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const diagnostics: JsonRpcTransportDiagnostic[] = [];
  const notifications: string[] = [];
  const callOrder: string[] = [];
  let requestCount = 0;

  const transport = new JsonRpcTransport({
    stdin,
    stdout,
    defaultTimeoutMs: 5_000,
    maxParseDiagnostics: 2,
    onDiagnostic: (d) => diagnostics.push(d),
    onNotification: (n) => {
      callOrder.push(`notif:${n.method}`);
      notifications.push(n.method);
    },
    onRequest: (req) => {
      requestCount += 1;
      if (req.method === 'sync_throw') {
        throw new Error('sync boom');
      }
      if (req.method === 'async_reject') {
        return Promise.reject(new Error('async boom'));
      }
    },
  });

  // 1. 畸形 NDJSON 有界限流（发 5 条畸形行，仅上报前 2 次诊断，不中断后续有效帧）
  stdout.write('not-json-1\nnot-json-2\nnot-json-3\nnot-json-4\nnot-json-5\n');
  assert.deepEqual(
    diagnostics.filter((d) => d.kind === 'malformed_json'),
    [
      { kind: 'malformed_json', count: 1 },
      { kind: 'malformed_json', count: 2 },
    ],
  );

  // 2. onResponse 必须在 resolve 之前且在同块后续行之前同步执行；即使 onResponse 抛错也不阻断 resolve 或后续行
  const handle = transport.startRpc<{ ok: boolean }>('demo/call', undefined, {
    onResponse: () => {
      callOrder.push('onResponse_sync');
      throw new Error('hook boom');
    },
  });
  const afterResolve = handle.promise.then((res) => {
    callOrder.push('promise_resolved');
    return res;
  });

  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: handle.id, result: { ok: true } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'after/same-chunk' })}\n`,
  );

  const resolved = await afterResolve;
  assert.deepEqual(resolved, { ok: true });
  assert.deepEqual(callOrder, ['onResponse_sync', 'notif:after/same-chunk', 'promise_resolved']);
  assert.ok(
    diagnostics.some((d) => d.kind === 'on_response_error' && d.method === 'demo/call' && d.count === 1),
  );

  // 3. onRequest 同步抛错与异步 rejection 均被捕获且上报诊断，不中断同块后续通知
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 'r1', method: 'sync_throw' })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 'r2', method: 'async_reject' })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'after/request-errors' })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(requestCount, 2);
  assert.ok(notifications.includes('after/request-errors'));
  assert.ok(diagnostics.some((d) => d.kind === 'on_request_error' && d.method === 'sync_throw'));
  assert.ok(diagnostics.some((d) => d.kind === 'on_request_error' && d.method === 'async_reject'));

  // 4. 显式 retainOnStdoutEof 在 EOF 后保留，非保留控制 RPC 立即拒绝 STDOUT_EOF
  const ctrlRpc = transport.startRpc('ctrl/op', undefined, { timeoutMs: 5_000 });
  const retainedRpc = transport.startRpc('long/op', undefined, {
    timeoutMs: null,
    retainOnStdoutEof: true,
  });
  await Promise.all([ctrlRpc.writePromise, retainedRpc.writePromise]);
  stdout.end();
  await assert.rejects(
    ctrlRpc.promise,
    (err: unknown) => err instanceof JsonRpcError && err.code === 'STDOUT_EOF',
  );
  let retainedSettled = false;
  void retainedRpc.promise.then(
    () => {
      retainedSettled = true;
    },
    () => {
      retainedSettled = true;
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(retainedSettled, false);
  transport.rejectRetainedPending(new Error('drain_done'));
  await assert.rejects(retainedRpc.promise, /drain_done/);

  // 5. sendResponse / sendError 写失败（含异步写回调报错与流销毁后不可写）均上报 reply_write_error 诊断
  const failingStdin = new Writable({
    autoDestroy: false,
    write(_chunk, _enc, cb) {
      cb(new Error('broken_pipe'));
    },
  });
  const failingStdout = new PassThrough();
  const writeDiags: JsonRpcTransportDiagnostic[] = [];
  const t2 = new JsonRpcTransport({
    stdin: failingStdin,
    stdout: failingStdout,
    onDiagnostic: (d) => writeDiags.push(d),
    onStdinError: () => {},
  });
  await assert.rejects(t2.sendResponse(1, { ok: true }), /broken_pipe/);
  await assert.rejects(t2.sendError(2, -32000, 'err'), /broken_pipe|不可写/);
  assert.equal(writeDiags.filter((d) => d.kind === 'reply_write_error').length, 2);
  t2.close();
  transport.close();
});

test('Wave 4.2b：ACP 生命周期将有界传输诊断告警合并入 Run result.warnings 且保持同步 endTurn 锁存', async () => {
  const api = createInProcessChild((msg, childApi) => {
    const id = msg['id'];
    const method = msg['method'];
    if (method === 'initialize') {
      childApi.sendRaw('malformed-banner-line\n');
      childApi.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (method === 'session/new') {
      childApi.send({ jsonrpc: '2.0', id, result: { sessionId: 'sess-w4' } });
    } else if (method === 'session/prompt') {
      childApi.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-w4',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } },
        },
      });
      childApi.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    } else if (method === 'session/close') {
      childApi.send({ jsonrpc: '2.0', id, result: {} });
      childApi.exitClean(0);
    }
  });

  const handle = startAcpLifecycle({
    runId: 'run-w4-acp',
    cwd: process.cwd(),
    capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    spawnProcess: () => api.proc,
    buildPromptBlocks: () => [{ type: 'text', text: 'hello' }],
    stopBudgetMs: 1_500,
  });

  const outcome = await handle.wait();
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.endTurnReceived, true);
  assert.ok(Array.isArray(outcome.result?.['warnings']));
  assert.ok((outcome.result?.['warnings'] as string[]).includes('transport_malformed_json'));
});

test('Wave 4.3：Codex 只读回读判别联合消除 Object.assign，失败路径先保存停稳证据不丢失未停稳风险', async () => {
  // 1. performCodexReadOnlyThreadRead 超时预检与 RPC 失败均返回显式判别联合，错误对象不挂 readbackStopEvidence
  const expiredRes = await performCodexReadOnlyThreadRead({
    targetThreadId: 'thr-1',
    hardDeadlineAt: 1_000,
    now: () => 2_000,
    executable: 'codex',
    cwd: process.cwd(),
    baseEnv: {},
    platform: process.platform,
    rpcTimeoutMs: 500,
    stopBudgetMs: 500,
  });
  assert.equal(expiredRes.ok, false);
  assert.equal('readbackStopEvidence' in expiredRes.error, false);
  assert.equal(expiredRes.stopEvidence.residualRisk, null);

  // 2. startCodexGptSession 断线后回读失败且回读进程无法自然退出（强制停稳产生未确认风险）：
  //    必须在判 ok 之前保存 readbackStopEvidence，确保终态按未停稳证据降级而非静默丢失
  let spawnCount = 0;
  const sessionHandle = startCodexGptSession({
    context: {
      runId: 'run-codex-w4-rb',
      caseId: 'case-codex-w4',
      segment: 1,
      instanceId: 'sc-w4-test',
      memberId: 'm1',
      role: 'worker',
      adapter: 'codex-gpt',
      purpose: 'execute',
      access: 'read',
      ephemeralTriState: 'persistent',
      cwd: process.cwd(),
      brief: 'check readback',
      prompt: 'check readback',
      threadTitle: 'w4-test',
    },
    cwd: process.cwd(),
    promptText: 'check readback',
    ephemeral: false,
    pendingDeliveryMeta: {},
    executable: 'codex',
    baseEnv: {},
    platform: process.platform,
    rpcTimeoutMs: 500,
    silenceWindowMs: 5_000,
    hardTimeoutMs: 5_000,
    stopBudgetMs: 250,
    spawnFn: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        // 主连接：完成 turn/start 后立即干净断开，触发断线只读回读
        const mainApi = createInProcessChild((msg, childApi) => {
          const id = msg['id'];
          const method = msg['method'];
          if (method === 'initialize') {
            childApi.sendRaw('non-json-codex-banner\n');
            childApi.send({ jsonrpc: '2.0', id, result: {} });
          } else if (method === 'project/list') {
            childApi.send({ jsonrpc: '2.0', id, result: { data: [] } });
          } else if (method === 'thread/start') {
            childApi.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-w4-rb' } } });
          } else if (method === 'thread/name/set') {
            childApi.send({ jsonrpc: '2.0', id, result: {} });
          } else if (method === 'thread/read') {
            childApi.send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-w4-rb', turns: [] } } });
          } else if (method === 'turn/start') {
            childApi.send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-w4-rb' } } });
            setTimeout(() => childApi.exitClean(0), 20);
          }
        });
        return mainApi.proc;
      }

      // 回读连接：thread/read 报错且子进程拒绝退出，导致 process-tree 产出未停稳 stopEvidence
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stuckChild = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        pid: number | undefined;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: () => boolean;
      };
      stuckChild.stdin = stdin;
      stuckChild.stdout = stdout;
      stuckChild.stderr = stderr;
      stuckChild.pid = undefined;
      stuckChild.exitCode = null;
      stuckChild.signalCode = null;
      stuckChild.kill = () => false;

      let buf = '';
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg['method'] === 'initialize') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg['id'], result: {} })}\n`);
            } else if (msg['method'] === 'thread/read') {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg['id'],
                  error: { code: -32000, message: 'readback_failed' },
                })}\n`,
              );
            }
          }
          nl = buf.indexOf('\n');
        }
      });
      return stuckChild as unknown as ReturnType<typeof spawnManagedProcess>;
    },
  });

  const outcome = await sessionHandle.wait();
  assert.equal(spawnCount, 2);
  assert.equal(outcome.status, 'unknown');
  assert.equal(outcome.stopEvidence?.exitSeen, false);
  assert.equal(outcome.stopEvidence?.residualRisk, 'process_still_alive');
  assert.equal(outcome.reason, 'process_still_alive');
  assert.ok(Array.isArray(outcome.result?.['warnings']));
  assert.ok((outcome.result?.['warnings'] as string[]).includes('transport_malformed_json'));
});

test('Wave 4.4：SidecarDiagnosticsRing 容量 N=16 聚合淘汰、零敏感泄漏与 /v1/health 可选暴露', async () => {
  let clock = 1_700_000_000_000;
  const observed: SidecarDiagnosticEntry[] = [];
  const ring = new SidecarDiagnosticsRing({
    now: () => {
      clock += 1_000;
      return clock;
    },
    onRecord: (entry) => observed.push(entry),
  });

  // 1. 同 { source, reason } 聚合递增 count 并刷新 lastAt
  const e1 = ring.record('signals', 'done_signal_write_failed');
  const e2 = ring.record('signals', 'done_signal_write_failed');
  assert.equal(e1.count, 1);
  assert.equal(e2.count, 2);
  assert.notEqual(e1.lastAt, e2.lastAt);
  assert.deepEqual(Object.keys(e2).sort(), ['count', 'lastAt', 'reason', 'source']);

  // 2. 结构性零敏感泄漏：路径、凭据、NDJSON、自由文本全部归一化为安全占位
  const leaky = ring.record(
    'C:\\Users\\secret\\auth.json',
    'Bearer sk-live-12345 {"jsonrpc":"2.0"} error detail',
  );
  assert.equal(leaky.source, 'unknown_source');
  assert.equal(leaky.reason, 'unknown_error');
  assert.equal(JSON.stringify(ring.snapshot()).includes('sk-live-12345'), false);
  assert.equal(JSON.stringify(ring.snapshot()).includes('auth.json'), false);

  // 3. 容量上限 N=16 淘汰最旧条目
  ring.clear();
  for (let i = 0; i < DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY + 4; i += 1) {
    ring.record('signals', `err_${i}`);
  }
  const snap = ring.snapshot();
  assert.equal(snap.length, DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY);
  assert.equal(snap[0]?.reason, 'err_4');
  assert.equal(snap[snap.length - 1]?.reason, `err_${DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY + 3}`);
  assert.ok(observed.length > 0);

  // 4. 统一 .done 发射与 pendingWakes 清理失败记入诊断环
  const recordedPairs: string[] = [];
  const rec = (source: string, reason: string) => recordedPairs.push(`${source}:${reason}`);
  const failingSignals: SignalsPort = {
    writeDone: async () => {
      throw new Error('disk_full_C:\\secret\\path');
    },
    readDone: () => null,
    prune: () => {
      throw new Error('prune_io_C:\\secret\\path');
    },
  };
  await buildSettlementSignalTasks(
    failingSignals,
    { runId: 'r1', runStatus: 'completed', caseId: 'c1', caseState: 'closed' },
    1,
    rec,
  );
  assert.deepEqual(recordedPairs, [
    'signals:done_signal_write_failed',
    'signals:done_signal_write_failed',
  ]);

  recordedPairs.length = 0;
  let wakeWriteOk = true;
  const flakySignals: SignalsPort = {
    writeDone: async () => {
      if (!wakeWriteOk) throw new Error('wake_io_err');
      return 'ok.done';
    },
    readDone: () => null,
    prune: () => 0,
  };
  const fakeStore = {
    listPendingWakes: () => [
      {
        caseId: 'c1',
        wake: {
          key: 'run:r1',
          scope: 'run' as const,
          runId: 'r1',
          status: 'unknown',
          createdAt: new Date().toISOString(),
        },
      },
    ],
    clearPendingWakes: () => {
      throw new Error('sqlite_busy');
    },
  } as unknown as StoreHandle;
  await flushStorePendingWakes(fakeStore, flakySignals, rec);
  assert.deepEqual(recordedPairs, ['pending_wakes:clear_pending_wakes_failed']);
  recordedPairs.length = 0;
  wakeWriteOk = false;
  await flushStorePendingWakes(fakeStore, flakySignals, rec);
  assert.deepEqual(recordedPairs, ['pending_wakes:wake_signal_write_failed']);

  // 5. GET /v1/health 在无诊断时省略 diagnostics，有后台失败时暴露最小稳定结构
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4-diag-'));
  const callbackEntries: SidecarDiagnosticEntry[] = [];
  let handle: Awaited<ReturnType<typeof startSidecar>> | null = null;
  try {
    const cleanEnv: Record<string, string | undefined> = { ...process.env };
    delete cleanEnv['AGY_OVERSEER_WORKER_ROLE'];
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: REPO_ROOT,
      pluginDataDir: tmpDir,
      env: cleanEnv,
    });
    handle = await startSidecar({
      layout,
      port: 0,
      idleTimeoutMs: 0,
      env: cleanEnv,
      signals: failingSignals,
      onDiagnostic: (entry) => callbackEntries.push(entry),
    });
    const client = new IpcClient({
      port: handle.runtime.port,
      expectedInstanceId: handle.runtime.instanceId,
      expectedProfile: 'next',
    });

    const cleanHealth = await client.health();
    assert.equal(cleanHealth.diagnostics, undefined);

    // 经真实 CaseEngine.flushSignals() -> signals.prune() 抛错端到端触发诊断环并验证 /v1/health
    await handle.engine?.flushSignals();
    await handle.engine?.flushSignals();
    const healthWithDiag = await client.health();
    assert.ok(Array.isArray(healthWithDiag.diagnostics));
    assert.equal(healthWithDiag.diagnostics?.length, 1);
    assert.equal(healthWithDiag.diagnostics?.[0]?.source, 'signals');
    assert.equal(healthWithDiag.diagnostics?.[0]?.reason, 'signals_prune_failed');
    assert.equal(healthWithDiag.diagnostics?.[0]?.count, 2);
    assert.deepEqual(
      Object.keys(healthWithDiag.diagnostics![0]!).sort(),
      ['count', 'lastAt', 'reason', 'source'],
    );
    assert.equal(callbackEntries.length, 2);
  } finally {
    await handle?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
