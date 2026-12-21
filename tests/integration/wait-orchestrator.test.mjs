// tests/integration/wait-orchestrator.test.mjs — v4 回执等待闭环集成测试：
// 覆盖 watcher 唤醒、15s 慢速兜底（3 类丢信号）、单飞 dirty 合并、Case 段号 superseded、
// waiting -> awaiting_human 映射、submit_wait 全分支状态表、真实 v4 Store/CaseEngine 闭环、终返 fail-closed 脱敏、取消生命周期与 512 KiB 分级降级。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { ERROR_CODES, parseInput } from '../../src/shared/contract.mjs';
import { createMcpServer } from '../../src/mcp/server.mjs';
import { createWaitHub } from '../../src/mcp/wait-hub.mjs';
import { fitWaitResponseBudget, measureFullJsonRpcBytes } from '../../src/mcp/wait-orchestrator.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { createProjectRegistry } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { createRunSignalEmitter } from '../../src/sidecar/signals.mjs';
import { openStore } from '../../src/store/index.mjs';

function mkTmp(prefix) {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeInitReq(id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {
        extensions: {
          'com.google.antigravity/ui': { supported: true },
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    },
  };
}

function makeActor(projectIds = ['proj-1'], conversationId = 'conv-wait-int') {
  return {
    subject: `app-root:${conversationId}`,
    conversationId,
    projectIds,
  };
}

function makeHost(tmpDir) {
  return {
    pluginRoot: tmpDir,
    pluginData: tmpDir,
    hasPluginData: true,
    isWorkerEnv: false,
  };
}

async function createWaitTestServer(
  tmpDir,
  {
    host = makeHost(tmpDir),
    principal = makeActor(['proj-1']),
    resolvePrincipal = async () => principal,
    ipc,
    readBoard = async () => '<html></html>',
    waitHub,
    init = true,
    ...rest
  } = {},
) {
  const server = createMcpServer({
    host,
    resolvePrincipal,
    ipc,
    readBoard,
    ...(waitHub !== undefined ? { waitHub } : {}),
    ...rest,
  });
  if (init) {
    await server.handleMessage(makeInitReq(1));
  }
  return server;
}

async function withWaitTestDir(prefix, fn) {
  const tmpDir = mkTmp(prefix);
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  try {
    return await fn({ tmpDir, signalsDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function createCaseTestHarness(tmpDir) {
  const projRoot = path.join(tmpDir, 'repo');
  const runsDir = path.join(tmpDir, 'runs');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  const emitter = createRunSignalEmitter({ signalsDir });
  let clockMs = 1_700_000_000_000;
  let idSeq = 0;
  const store = openStore({
    dbPath: path.join(tmpDir, 'overseer-v4.sqlite'),
    runsDir,
    clock: () => (clockMs += 100),
    idGenerator: () => `wait-int-${String(++idSeq).padStart(4, '0')}`,
  });
  store.recover({ instanceId: 'inst-wait-int' });

  const pendingControllers = new Map();
  const driverRegistry = createDriverRegistry({
    drivers: ['codex-gpt', 'agy-acp'].map((id) => ({
      id,
      capabilities: {
        adapter: id,
        role: id === 'codex-gpt' ? 'gpt' : 'acp',
        stop: id === 'codex-gpt' ? 'external' : 'process',
        inlinePeer: id !== 'codex-gpt',
        resumeSession: true,
        memoryIsolation: 'none',
        supportsImages: id === 'agy-acp',
        supportsWorktree: id !== 'codex-gpt',
        defaultMemoryScope: null,
      },
      probe: async () => ({ id, available: true, reason: null, warnings: [] }),
      start(spec) {
        let resolveDone;
        const done = new Promise((resolve) => {
          resolveDone = resolve;
        });
        pendingControllers.set(spec.runId, resolveDone);
        return { done, async stop() { resolveDone({ status: 'cancelled', reason: 'stop' }); }, async dispose() {} };
      },
    })),
  });
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    signals: emitter,
    runsDir,
    instanceId: 'inst-wait-int',
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    projects: createProjectRegistry({
      initialProjects: { 'proj-1': { projectId: 'proj-1', root: projRoot } },
    }),
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
    instanceId: 'inst-wait-int',
    runsDir,
  });

  return {
    projRoot,
    runsDir,
    signalsDir,
    emitter,
    store,
    caseEngine,
    service,
    settle(runId, outcome = { status: 'completed', reason: 'completed', result: { preview: '完成' } }) {
      const fn = pendingControllers.get(runId);
      assert.ok(fn, `未找到挂起控制器：${runId}`);
      pendingControllers.delete(runId);
      fn(outcome);
    },
    async cleanup() {
      for (const fn of pendingControllers.values()) {
        fn({ status: 'cancelled', reason: 'test_cleanup' });
      }
      pendingControllers.clear();
      await service.disposeAll({ timeoutMs: 2000 });
      await emitter.flush(2000);
      store.close();
    },
  };
}

test('1. overseer_wait：watcher 即时唤醒、mode=any 仅将 pending 入 nextWait', async () => {
  const tmpDir = mkTmp('ovsr-wait-orch-1-');
  const harness = createCaseTestHarness(tmpDir);
  const waitHub = createWaitHub({ signalsDir: harness.signalsDir });
  const actor = makeActor();
  const keepAlive = setInterval(() => {}, 50);
  try {
    const server = await createWaitTestServer(tmpDir, {
      principal: actor,
      ipc: { call: (req) => harness.service.call(req) },
      waitHub,
      waitSlowTickMs: 5000,
    });

    const r1 = await harness.service.call({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-w1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't1' },
    });
    const r2 = await harness.service.call({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-w2', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't2' },
    });
    const run1 = r1.data.runId;
    const run2 = r2.data.runId;

    const waitPromise = server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'overseer_wait',
        arguments: {
          targets: [
            { kind: 'run', runId: run1 },
            { kind: 'run', runId: run2 },
          ],
          mode: 'any',
          timeoutSec: 10,
        },
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    harness.settle(run1, { status: 'completed', reason: 'completed', result: { preview: 'r1 done' } });

    const resp = await waitPromise;
    const sc = resp.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.data.tool, 'overseer_wait');
    assert.equal(sc.data.timedOut, false);
    assert.equal(sc.data.items.find((i) => i.ref === run1).state, 'settled');
    assert.equal(sc.data.items.find((i) => i.ref === run2).state, 'pending');
    assert.equal(sc.data.counts.settled, 1);
    assert.equal(sc.data.counts.pending, 1);
    assert.deepEqual(sc.data.nextWait, {
      tool: 'overseer_wait',
      arguments: {
        targets: [{ kind: 'run', runId: run2 }],
        mode: 'any',
        timeoutSec: 10,
      },
    });
    assert.equal(waitHub.getSubscriberCount(), 0);
    assert.equal(waitHub.hasActiveWatcher(), false);
  } finally {
    clearInterval(keepAlive);
    waitHub.close();
    await harness.cleanup();
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('2. 15s 慢速兜底（缩放至 50ms）：覆盖缺信号、旧合法 .done 残留与目录重建三类丢信号', async () => {
  const tmpDir = mkTmp('ovsr-wait-slow-');
  const harness = createCaseTestHarness(tmpDir);
  const waitHub = createWaitHub({ signalsDir: harness.signalsDir });
  const actor = makeActor();
  const keepAlive = setInterval(() => {}, 50);
  try {
    const server = await createWaitTestServer(tmpDir, {
      principal: actor,
      ipc: { call: (req) => harness.service.call(req) },
      waitHub,
      waitSlowTickMs: 50,
    });

    const d1 = await harness.service.call({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-slow-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't' },
    });
    const run1 = d1.data.runId;
    const wait1 = server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: run1 }], timeoutSec: 5 } },
    });
    await new Promise((r) => setTimeout(r, 25));
    fs.rmSync(harness.signalsDir, { recursive: true, force: true });
    fs.mkdirSync(harness.signalsDir, { recursive: true });
    harness.store.settleRun({
      runId: run1,
      instanceId: 'inst-wait-int',
      status: 'completed',
      reason: 'completed',
    });
    fs.rmSync(path.join(harness.signalsDir, `${run1}.done`), { force: true });
    const resp1 = await wait1;
    assert.equal(resp1.result.structuredContent.data.items[0].state, 'settled');
    assert.equal(resp1.result.structuredContent.data.timedOut, false);

    const d2 = await harness.service.call({
      actor,
      op: 'dispatch',
      input: { requestId: 'req-slow-2', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't2' },
    });
    const run2 = d2.data.runId;
    fs.writeFileSync(
      path.join(harness.signalsDir, `${run2}.done`),
      JSON.stringify({ v: 1, runId: run2, status: 'completed', endedAt: Date.now() }),
      'utf8',
    );
    const wait2 = server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: run2 }], timeoutSec: 5 } },
    });
    await new Promise((r) => setTimeout(r, 30));
    harness.settle(run2);
    const resp2 = await wait2;
    assert.equal(resp2.result.structuredContent.data.items[0].state, 'settled');
    assert.equal(resp2.result.structuredContent.data.timedOut, false);
  } finally {
    clearInterval(keepAlive);
    waitHub.close();
    await harness.cleanup();
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('3. 委托 Case 分段等待：waiting -> awaiting_human、resume 后旧段 superseded、未来段拒挂、缺段 error 与真实 v4 submit_wait 闭环', async () => {
  const tmpDir = mkTmp('ovsr-wait-case-');
  const harness = createCaseTestHarness(tmpDir);
  const waitHub = createWaitHub({ signalsDir: harness.signalsDir });
  const actor = makeActor();
  const keepAlive = setInterval(() => {}, 50);
  try {
    const startRes = harness.store.startCase({
      actor,
      kind: 'case',
      input: parseInput('case', {
        action: 'start',
        requestId: 'req-case-seg1',
        projectId: 'proj-1',
        template: 'salon',
        brief: '段号测试',
        startMode: 'sequential',
        members: [
          { id: 'a', alias: 'A', profile: 'agy-expert', purpose: 'research', access: 'read' },
          { id: 'b', alias: 'B', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      }),
      project: { projectId: 'proj-1', root: harness.projRoot },
      instanceId: 'inst-wait-int',
      initialRuns: [],
    });
    const caseId = startRes.case.id;
    assert.equal(startRes.receipt.segment, 1);
    assert.equal(startRes.receipt.waitId, `${caseId}.s1`);

    const server = await createWaitTestServer(tmpDir, {
      principal: actor,
      ipc: { call: (req) => harness.service.call(req) },
      waitHub,
      waitSlowTickMs: 50,
    });

    // 3a) pause -> state === 'waiting' 映射为 awaiting_human 并透出 caseState: 'waiting'
    harness.store.controlCase({
      actor,
      input: { action: 'pause', requestId: 'req-case-pause1', caseId, expectedRevision: 1, reason: 'ask_human' },
    });
    const awaitResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'case', caseId, segment: 1 }], timeoutSec: 5 } },
    });
    const awaitItem = awaitResp.result.structuredContent.data.items[0];
    assert.equal(awaitItem.state, 'awaiting_human');
    assert.equal(awaitItem.caseState, 'waiting');
    assert.equal(awaitItem.waitId, `${caseId}.s1`);

    // 3b) resume 推进至 segment=2，等待 segment=1 返回 superseded（不伪造新段 status）
    const resumed = harness.store.controlCase({
      actor,
      input: { action: 'resume', requestId: 'req-case-seg2', caseId, expectedRevision: 2, message: '继续第二段' },
    });
    assert.equal(resumed.receipt.segment, 2);
    assert.equal(resumed.receipt.waitId, `${caseId}.s2`);

    const supResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'overseer_wait',
        arguments: {
          targets: [
            { kind: 'case', caseId, segment: 1 },
            { kind: 'case', caseId, segment: 3 },
          ],
          requestIds: ['req-case-seg1'],
          mode: 'all',
          timeoutSec: 5,
        },
      },
    });
    const items = supResp.result.structuredContent.data.items;
    const aliases = supResp.result.structuredContent.data.aliases;
    assert.equal(supResp.result.structuredContent.data.counts.total, 2);
    assert.equal(supResp.result.structuredContent.data.counts.superseded, 1);
    assert.equal(supResp.result.structuredContent.data.counts.error, 1);
    const oldTarget = items.find((i) => i.ref === `${caseId}.s1`);
    assert.equal(oldTarget.state, 'superseded');
    assert.equal(oldTarget.targetSegment, 1);
    assert.equal(oldTarget.currentSegment, 2);
    assert.equal(oldTarget.waitId, `${caseId}.s1`);
    assert.equal(Object.hasOwn(oldTarget, 'status'), false);
    const futureTarget = items.find((i) => i.ref === `${caseId}.s3`);
    assert.equal(futureTarget.state, 'error');
    assert.equal(futureTarget.errorCode, ERROR_CODES.INVALID_INPUT);
    assert.ok(aliases.some((a) => a.ref === 'req-case-seg1' && a.targetKey === `case:${caseId}:s1` && a.segment === 1 && a.waitId === `${caseId}.s1`));
    assert.equal(supResp.result.structuredContent.data.nextWait, null);

    // 3c) 真实 v4 overseer_submit_wait(dispatch) 全链路：accepted:true 无 status 初始回执仍正常等待直至结算
    const swPromise = server.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: { requestId: 'req-real-sw-d1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '真实闭环', timeoutSec: 5 },
      },
    });
    let rec = null;
    const pollDeadline = Date.now() + 2000;
    while (Date.now() < pollDeadline) {
      rec = harness.store.getRequest('req-real-sw-d1');
      if (rec?.receipt?.runId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(rec?.receipt?.runId);
    harness.settle(rec.receipt.runId, { status: 'completed', reason: 'completed', result: { preview: 'real-ok' } });
    const swResp = await swPromise;
    assert.equal(swResp.result.structuredContent.ok, true);
    assert.equal(swResp.result.structuredContent.data.items[0].state, 'settled');
    assert.equal(swResp.result.structuredContent.data.receipt.status, 'completed');

    // 3d) 旧 Sidecar 缺段号 -> error
    const oldServer = await createWaitTestServer(tmpDir, {
      principal: actor,
      ipc: {
        async call({ input }) {
          if (input.view === 'case_status') {
            return { ok: true, data: { caseId: 'old-case', state: 'running' } };
          }
          return { ok: true, data: { caseId: 'old-case', state: 'running', segment: 2 } };
        },
      },
      waitHub,
      waitSlowTickMs: 50,
    });
    const oldResp = await oldServer.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'overseer_wait',
        arguments: {
          targets: [{ kind: 'case', caseId: 'old-case' }],
          requestIds: ['req-old-case'],
          mode: 'all',
          timeoutSec: 5,
        },
      },
    });
    assert.ok(oldResp.result.structuredContent.data.items.every((i) => i.state === 'error' && typeof i.errorCode === 'string'));
    assert.equal(oldResp.result.structuredContent.data.nextWait, null);
  } finally {
    clearInterval(keepAlive);
    waitHub.close();
    await harness.cleanup();
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('4. overseer_submit_wait 状态矩阵：禁 pause/close/release 零 IPC、过滤 advisories 与写后取消抑制', async () => {
  const tmpDir = mkTmp('ovsr-submit-wait-');
  const waitHub = createWaitHub({ signalsDir: path.join(tmpDir, 'signals') });
  fs.mkdirSync(path.join(tmpDir, 'signals'), { recursive: true });
  try {
    let ipcCalls = 0;
    const guardServer = await createWaitTestServer(tmpDir, {
      ipc: { async callWithMeta() { ipcCalls += 1; return { result: { ok: true, data: {} }, writeDispatched: true }; } },
      waitHub,
    });
    for (const forbidden of [
      { action: 'pause', requestId: 'r-pause', caseId: 'c1', expectedRevision: 1 },
      { action: 'close', requestId: 'r-close', caseId: 'c1', expectedRevision: 1 },
      { action: 'release', requestId: 'r-rel', caseId: 'c1', expectedRevision: 1, runId: 'r1' },
    ]) {
      const errResp = await guardServer.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'overseer_submit_wait', arguments: forbidden },
      });
      assert.equal(errResp.error.code, -32602);
      assert.equal(errResp.error.data.code, ERROR_CODES.INVALID_INPUT);
    }
    assert.equal(ipcCalls, 0);

    const advQueries = [];
    const advServer = await createWaitTestServer(tmpDir, {
      ipc: {
        async callWithMeta({ op, input }) {
          if (op === 'dispatch') {
            return {
              writeDispatched: true,
              aborted: false,
              result: {
                ok: true,
                data: {
                  accepted: true,
                  runId: 'run-secret-1',
                  caseId: 'case-secret-1',
                  requestId: input.requestId,
                  projectId: 'proj-1',
                  status: 'running',
                  threadId: null,
                  advisories: [{ code: 'active_case_overlap', projectIds: ['proj-1', 'proj-secret'] }],
                },
              },
            };
          }
          advQueries.push(input.view);
          if (input.view === 'request') {
            return {
              writeDispatched: true,
              aborted: false,
              result: {
                ok: true,
                data: {
                  accepted: true,
                  runId: 'run-secret-1',
                  caseId: 'case-secret-1',
                  requestId: input.requestId,
                  projectId: 'proj-1',
                  status: 'completed',
                  threadId: 'thread-gpt-fresh',
                },
              },
            };
          }
          return {
            writeDispatched: true,
            aborted: false,
            result: {
              ok: true,
              data: {
                runId: 'run-secret-1',
                status: 'completed',
                threadId: 'thread-gpt-fresh',
                activityText: 'done',
                updatedAt: 10,
              },
            },
          };
        },
      },
      waitHub,
    });
    const okResp = await advServer.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: { requestId: 'req-adv-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
      },
    });
    assert.equal(okResp.result.structuredContent.ok, true);
    assert.equal(okResp.result.structuredContent.data.items[0].state, 'settled');
    assert.ok(advQueries.includes('request'));
    assert.equal(okResp.result.structuredContent.data.receipt.status, 'completed');
    assert.equal(okResp.result.structuredContent.data.receipt.threadId, 'thread-gpt-fresh');
    assert.deepEqual(okResp.result.structuredContent.data.advisories, [
      { code: 'active_case_overlap', projectIds: ['proj-1', 'proj-secret'] },
    ]);

    // 写已发后收取消：有界等写完成（不中止写），不起新终核，抑制回包
    let writeFinished = false;
    let finalVerifyQueried = false;
    const cancelAfterWriteCtl = new AbortController();
    const cancelWriteServer = await createWaitTestServer(tmpDir, {
      ipc: {
        async callWithMeta({ op }) {
          if (op === 'dispatch') {
            await new Promise((r) => setTimeout(r, 25));
            cancelAfterWriteCtl.abort();
            await new Promise((r) => setTimeout(r, 25));
            writeFinished = true;
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, runId: 'r-w', requestId: 'req-cw', projectId: 'proj-1', status: 'running' } } };
          }
          finalVerifyQueried = true;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-w', status: 'running' } } };
        },
      },
      waitHub,
    });
    const cancelledResp = await cancelWriteServer.handleMessage(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'overseer_submit_wait', arguments: { requestId: 'req-cw', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' } },
      },
      { signal: cancelAfterWriteCtl.signal },
    );
    assert.equal(writeFinished, true);
    assert.equal(finalVerifyQueried, false);
    assert.equal(cancelledResp, null);
  } finally {
    waitHub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. attachStdio 取消生命周期与 512 KiB 降级', async () => {
  const tmpDir = mkTmp('ovsr-wait-stdio-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  try {
    const server = await createWaitTestServer(tmpDir, {
      init: false,
      ipc: {
        async callWithMeta() {
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-hang', status: 'running', updatedAt: 1 } } };
        },
      },
      readBoard: async () => '<html></html>',
      waitHub,
      waitSlowTickMs: 200,
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
    rl.on('line', (line) => lines.push(JSON.parse(line)));

    const transport = server.attachStdio({ input, output });
    input.write(
      `${JSON.stringify(makeInitReq(1))}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } })}\n`,
    );
    await transport.waitIdle();
    assert.equal(lines.length, 1);

    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r-hang' }], timeoutSec: 30 } } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`,
    );
    await transport.waitIdle();
    assert.equal(lines.length, 1);
    assert.equal(waitHub.getSubscriberCount(), 0);
    transport.close();
    transport.close();
    rl.close();

    const giantPayload = {
      ok: true,
      data: {
        tool: 'overseer_wait',
        mode: 'any',
        timedOut: false,
        cancelled: false,
        items: [{ ref: 'r1', kind: 'run', state: 'pending', summary: 'x'.repeat(10_000) }],
        aliases: [{ ref: 'r1', targetKey: 'run:r1', runId: 'r1' }],
        counts: { total: 1, settled: 0, awaiting_human: 0, superseded: 0, pending: 1, error: 0 },
        nextWait: { tool: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r1' }], mode: 'any', timeoutSec: 10 } },
      },
    };
    const compressed = fitWaitResponseBudget({ rpcId: 1, payload: giantPayload, isSubmitWait: false, maxResponseBytes: 1500 });
    assert.equal(compressed.ok, true);
    assert.equal(compressed.data.truncated, true);
    assert.ok(compressed.data.items[0].summary.length <= 120);

    const tooLargeWait = fitWaitResponseBudget({ rpcId: 1, payload: giantPayload, isSubmitWait: false, maxResponseBytes: 560 });
    assert.equal(tooLargeWait.ok, false);
    assert.equal(tooLargeWait.error.code, ERROR_CODES.TOO_LARGE);
    assert.ok(measureFullJsonRpcBytes(1, tooLargeWait) <= 560);

    const minSubmitExpected = {
      ok: true,
      data: {
        tool: 'overseer_submit_wait',
        mode: 'any',
        timedOut: false,
        cancelled: false,
        items: [],
        aliases: [],
        counts: { total: 0, settled: 0, awaiting_human: 0, superseded: 0, pending: 0, error: 0 },
        nextWait: null,
        receipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' },
        truncated: true,
      },
    };
    const minCap = measureFullJsonRpcBytes(1, minSubmitExpected);
    const minSubmit = fitWaitResponseBudget({
      rpcId: 1,
      payload: { ok: true, data: { ...giantPayload.data, tool: 'overseer_submit_wait', receipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' } } },
      isSubmitWait: true,
      submittedRequestId: 'req-min',
      minimalReceipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' },
      maxResponseBytes: minCap,
    });
    assert.equal(minSubmit.ok, true);
    assert.deepEqual(minSubmit.data.receipt, { requestId: 'req-min', caseId: 'c1', runId: 'r1' });
    assert.ok(measureFullJsonRpcBytes(1, minSubmit) <= minCap);
  } finally {
    waitHub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. P0/P1 定点回归：截止线零泄 raw reason、submit_wait 严格终核证据、锁段重绑防护、同目标归并与 mode:all', async (t) => {
  await withWaitTestDir('ovsr-wait-p0p1-', async ({ tmpDir, signalsDir }) => {
    const waitHub = createWaitHub({ signalsDir });
    try {
      await t.test('6a. 终核回调推进越过截止线时双份回包 fail-closed 零泄露', async () => {
        let mono = 0;
        let called = false;
        const p01Server = await createWaitTestServer(tmpDir, {
          nowMono: () => mono,
          waitHardBudgetMs: 60_000,
          waitFinalVerifyGraceMs: 1000,
          ipc: {
            async callWithMeta(_req, opts) {
              if (opts?.useCache === false) {
                called = true;
                mono = 5000;
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-p01', state: 'running', segment: 7, waitId: 'case-p01.s7', reason: 'SECRET_BIZ_SEG_7' } } };
              }
              mono = 1000;
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-p01', state: 'running', segment: 7, waitId: 'case-p01.s7', reason: 'wait-phase' } } };
            },
          },
          waitHub,
          waitSlowTickMs: 60_000,
        });
        const resp = await p01Server.handleMessage({
          jsonrpc: '2.0', id: 10, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'case', caseId: 'case-p01', segment: 7 }], timeoutSec: 1 } },
        });
        assert.equal(called, true);
        const text = resp.result.content[0].text;
        for (const leaked of ['SECRET_BIZ_SEG_7', 'wait-phase']) {
          assert.equal(text.includes(leaked), false);
        }
        assert.equal(resp.result.structuredContent.data.items[0].state, 'error');
        assert.equal(resp.result.structuredContent.data.aliases.length, 0);
      });

      await t.test('6b. submit_wait 异常终核响应矩阵一律 fail-closed', async () => {
        for (const badFinal of [
          { label: 'empty_data', requestData: {}, statusData: {} },
          { label: 'run_mismatch', requestData: { runId: 'OTHER-RUN', requestId: 'req-bad', status: 'completed' }, statusData: { runId: 'OTHER-RUN', status: 'completed' } },
          { label: 'invalid_status', requestData: { runId: 'run-orig', requestId: 'req-bad', status: 'bogus_state' }, statusData: { runId: 'run-orig', status: 'bogus_state' } },
          { label: 'valid_request_bad_status', requestData: { runId: 'run-orig', requestId: 'req-bad', status: 'completed' }, statusData: { runId: 'run-orig', status: 'bogus_state' } },
          { label: 'missing_request_id', requestData: { runId: 'run-orig', status: 'completed' }, statusData: { runId: 'run-orig', status: 'completed' } },
          { label: 'dispatch_wrongly_returns_case_only', requestData: { caseId: 'case-wrong', requestId: 'req-bad', segment: 1, waitId: 'case-wrong.s1', state: 'closed' }, statusData: { caseId: 'case-wrong', segment: 1, waitId: 'case-wrong.s1', state: 'closed' } },
        ]) {
          const s = await createWaitTestServer(tmpDir, {
            ipc: {
              async callWithMeta({ op, input }) {
                if (op === 'dispatch') {
                  return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, runId: 'run-orig', requestId: input.requestId, status: 'completed' } } };
                }
                return { writeDispatched: true, aborted: false, result: { ok: true, data: input.view === 'request' ? badFinal.requestData : badFinal.statusData } };
              },
            },
            waitHub,
          });
          const r = await s.handleMessage({
            jsonrpc: '2.0', id: 11, method: 'tools/call',
            params: { name: 'overseer_submit_wait', arguments: { requestId: 'req-bad', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' } },
          });
          const sc = r.result.structuredContent;
          assert.equal('receipt' in sc.data, false, badFinal.label);
          assert.equal(sc.data.items[0].state, 'error', badFinal.label);
        }
      });

      await t.test('6c. 缺 requestSegment 且无 accepted:true 拒回落、waiting -> awaiting_human 刷新、superseded 与 unresolvedRunIds 展示', async () => {
        const missingSegServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta() {
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-noseg', segment: 2, waitId: 'case-noseg.s2', state: 'running' } } };
            },
          },
          waitHub,
        });
        const missingSegResp = await missingSegServer.handleMessage({
          jsonrpc: '2.0', id: 12, method: 'tools/call',
          params: {
            name: 'overseer_submit_wait',
            arguments: { action: 'start', requestId: 'req-noseg', projectId: 'proj-1', template: 'salon', brief: 'test', members: [{ id: 'a', profile: 'agy-expert' }, { id: 'b', profile: 'gpt-expert' }] },
          },
        });
        assert.equal(missingSegResp.result.structuredContent.data.items[0].state, 'error');
        assert.equal('receipt' in missingSegResp.result.structuredContent.data, false);

        const awaitServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta({ op, input }) {
              if (op === 'case') {
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-ah', requestId: input.requestId, segment: 1, waitId: 'case-ah.s1', requestSegment: 1, requestWaitId: 'case-ah.s1', revision: 1, state: 'waiting' } } };
              }
              if (input.view === 'request') {
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-ah', requestId: 'req-ah', segment: 1, waitId: 'case-ah.s1', requestSegment: 1, requestWaitId: 'case-ah.s1', revision: 1, state: 'waiting' } } };
              }
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-ah', segment: 1, waitId: 'case-ah.s1', revision: 3, state: 'waiting', unresolvedRunIds: ['r-ext-1'] } } };
            },
          },
          waitHub,
        });
        const ahResp = await awaitServer.handleMessage({
          jsonrpc: '2.0', id: 13, method: 'tools/call',
          params: {
            name: 'overseer_submit_wait',
            arguments: { action: 'start', requestId: 'req-ah', projectId: 'proj-1', template: 'salon', brief: 'test', members: [{ id: 'a', profile: 'agy-expert' }, { id: 'b', profile: 'gpt-expert' }] },
          },
        });
        const ahData = ahResp.result.structuredContent.data;
        assert.equal(ahData.items[0].state, 'awaiting_human');
        assert.equal(ahData.items[0].caseState, 'waiting');
        assert.ok(ahData.items[0].summary.includes('r-ext-1'));
        assert.equal(ahData.receipt.revision, 3);
        assert.deepEqual(ahData.receipt.unresolvedRunIds, ['r-ext-1']);

        const supSubmitServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta({ op, input }) {
              if (op === 'case') {
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-sup', requestId: input.requestId, segment: 1, waitId: 'case-sup.s1', requestSegment: 1, requestWaitId: 'case-sup.s1', state: 'waiting' } } };
              }
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-sup', requestId: 'req-sup-sub', segment: 2, waitId: 'case-sup.s2', requestSegment: 1, requestWaitId: 'case-sup.s1', state: 'closed' } } };
            },
          },
          waitHub,
        });
        const supSubResp = await supSubmitServer.handleMessage({
          jsonrpc: '2.0', id: 14, method: 'tools/call',
          params: {
            name: 'overseer_submit_wait',
            arguments: { action: 'start', requestId: 'req-sup-sub', projectId: 'proj-1', template: 'salon', brief: 'test', members: [{ id: 'a', profile: 'agy-expert' }, { id: 'b', profile: 'gpt-expert' }] },
          },
        });
        const supSubData = supSubResp.result.structuredContent.data;
        assert.equal(supSubData.items[0].state, 'superseded');
        assert.equal(Object.hasOwn(supSubData.items[0], 'status'), false);
        assert.equal(supSubData.items[0].waitId, 'case-sup.s1');
        assert.equal(supSubData.aliases[0].targetKey, 'case:case-sup:s1');
        assert.equal(supSubData.receipt.segment, 2);
        assert.equal(supSubData.receipt.state, 'closed');
      });

      await t.test('6d. mode=any 入口先锁省略段号 Case 防止终核重绑', async () => {
        let caseSeg = 1;
        let casePolls = 0;
        const anyLockServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta({ input }) {
              if (input.view === 'status') {
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-fast', status: 'completed', updatedAt: 1 } } };
              }
              casePolls += 1;
              const cur = caseSeg;
              if (casePolls === 1) caseSeg = 2;
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-lock', segment: cur, waitId: `case-lock.s${cur}`, state: 'running', updatedAt: cur } } };
            },
          },
          waitHub,
          waitSlowTickMs: 60_000,
        });
        const resp = await anyLockServer.handleMessage({
          jsonrpc: '2.0', id: 15, method: 'tools/call',
          params: {
            name: 'overseer_wait',
            arguments: { targets: [{ kind: 'run', runId: 'run-fast' }, { kind: 'case', caseId: 'case-lock' }], mode: 'any', timeoutSec: 5 },
          },
        });
        const lockItem = resp.result.structuredContent.data.items.find((i) => i.ref === 'case-lock');
        assert.equal(lockItem.state, 'superseded');
        assert.equal(lockItem.targetSegment, 1);
        assert.equal(lockItem.currentSegment, 2);
      });

      await t.test('6e. 省略段号 Case 入口离线不阻塞兄弟 Run 且恢复后不静默绑新段', async () => {
        let offCalls = 0;
        const offServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta({ input }) {
              if (input.view === 'case_status') {
                offCalls += 1;
                if (offCalls === 1) {
                  return { writeDispatched: false, aborted: false, result: { ok: false, error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'offline', next: 'refresh' } } };
                }
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-off', segment: 2, waitId: 'case-off.s2', state: 'running' } } };
              }
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-done-sib', status: 'completed', updatedAt: 1 } } };
            },
          },
          waitHub,
          waitSlowTickMs: 60_000,
        });
        const offResp = await offServer.handleMessage({
          jsonrpc: '2.0', id: 151, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'case', caseId: 'case-off' }, { kind: 'run', runId: 'run-done-sib' }], mode: 'any', timeoutSec: 5 } },
        });
        assert.equal(offResp.result.structuredContent.data.items.find((i) => i.ref === 'case-off').state, 'error');
        assert.equal(offResp.result.structuredContent.data.items.find((i) => i.ref === 'run-done-sib').state, 'settled');
        assert.equal(offCalls, 1);
      });

      await t.test('6f. 同目标多引用归并防重复终核与 nextWait 保留 mode=all', async () => {
        let statusCallsForMerge = 0;
        const mergeServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta({ input }) {
              if (input.view === 'request') {
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-merge', requestId: 'req-merge', status: 'completed' } } };
              }
              statusCallsForMerge += 1;
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-merge', status: statusCallsForMerge <= 2 ? 'completed' : 'running', updatedAt: statusCallsForMerge } } };
            },
          },
          waitHub,
          waitSlowTickMs: 60_000,
        });
        const mergeResp = await mergeServer.handleMessage({
          jsonrpc: '2.0', id: 17, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'run-merge' }], requestIds: ['req-merge'], mode: 'all', timeoutSec: 5 } },
        });
        assert.equal(mergeResp.result.structuredContent.data.counts.total, 1);
        assert.equal(mergeResp.result.structuredContent.data.items[0].state, 'settled');
        assert.equal(mergeResp.result.structuredContent.data.aliases.length, 2);

        let modeClock = 0;
        const allModeServer = await createWaitTestServer(tmpDir, {
          nowMono: () => modeClock,
          ipc: {
            async callWithMeta({ input }) {
              modeClock += 600;
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: input.runId, status: 'running', updatedAt: 1 } } };
            },
          },
          waitHub,
          waitSlowTickMs: 60_000,
        });
        const allResp = await allModeServer.handleMessage({
          jsonrpc: '2.0', id: 18, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r-all-1' }, { kind: 'run', runId: 'r-all-2' }], mode: 'all', timeoutSec: 1 } },
        });
        assert.equal(allResp.result.structuredContent.data.nextWait.arguments.mode, 'all');
      });
    } finally {
      waitHub.close();
    }
  });
});

test('7. watcher 单飞合并(禁 tick)、目录重建/旧回调屏蔽、server.close() 终止在途、重复/超长 RPC ID 与 scanSignals 定点读取', async (t) => {
  await withWaitTestDir('ovsr-wait-gap-', async ({ tmpDir, signalsDir }) => {
    await t.test('7a. 禁 tick 单飞 dirty 合并唤醒完成', async () => {
      const hubA = createWaitHub({ signalsDir });
      let inFlight = 0;
      let maxInFlight = 0;
      let checkCalls = 0;
      let releaseFirst;
      let firstStarted;
      const firstStartedPromise = new Promise((r) => { firstStarted = r; });
      const firstGate = new Promise((r) => { releaseFirst = r; });
      try {
        const watcherServer = await createWaitTestServer(tmpDir, {
          ipc: {
            async callWithMeta() {
              checkCalls += 1;
              const myCall = checkCalls;
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              try {
                if (myCall === 1) {
                  firstStarted();
                  await firstGate;
                  return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-dirty', status: 'running', updatedAt: myCall } } };
                }
                return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-dirty', status: 'completed', updatedAt: myCall } } };
              } finally {
                inFlight -= 1;
              }
            },
          },
          waitHub: hubA,
          waitSlowTickMs: 60_000,
        });
        const wp = watcherServer.handleMessage({
          jsonrpc: '2.0', id: 21, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r-dirty' }], timeoutSec: 10 } },
        });
        await firstStartedPromise;
        for (let i = 1; i <= 3; i += 1) {
          fs.writeFileSync(path.join(signalsDir, 'r-dirty.done'), JSON.stringify({ v: 1, runId: 'r-dirty', status: 'completed', endedAt: Date.now() + i }), 'utf8');
          await new Promise((r) => setTimeout(r, 15));
        }
        releaseFirst();
        const wResp = await wp;
        assert.equal(wResp.result.structuredContent.data.items[0].state, 'settled');
        assert.equal(maxInFlight, 1);
      } finally {
        hubA.close();
      }
    });

    await t.test('7b. 目录重建(ino 变更)重建 watcher 并屏蔽旧回调', () => {
      const origWatch = fs.watch;
      const origLstat = fs.lstatSync;
      const fakeWatchers = [];
      const savedErrorHandlers = [];
      let fakeIno = 100n;
      const fakeHubDir = path.join(tmpDir, 'rebuilt-sig');
      fs.mkdirSync(fakeHubDir, { recursive: true });
      fs.lstatSync = (p, opts) => {
        if (String(p).toLowerCase() === fakeHubDir.toLowerCase()) {
          const real = origLstat(p, opts);
          return { ...real, isSymbolicLink: () => false, isDirectory: () => true, dev: 1n, ino: fakeIno, birthtimeMs: Number(fakeIno), birthtimeNs: fakeIno * 1000n };
        }
        return origLstat(p, opts);
      };
      fs.watch = (_dir, _opts, cb) => {
        const idx = fakeWatchers.length;
        const listeners = new Map();
        const fw = {
          cb,
          closed: false,
          on(ev, fn) { listeners.set(ev, fn); if (ev === 'error') savedErrorHandlers[idx] = fn; },
          removeAllListeners() { listeners.clear(); },
          close() { fw.closed = true; },
          unref() {},
        };
        fakeWatchers.push(fw);
        return fw;
      };
      try {
        const hubB = createWaitHub({ signalsDir: fakeHubDir });
        const events = [];
        const sub = hubB.subscribe({ getSignalIds: () => new Set(['sig-1']), onEvent: (e) => events.push(e) });
        fakeIno = 200n;
        hubB.ensureWatcher();
        assert.equal(fakeWatchers[0].closed, true);
        fakeWatchers[0].cb('rename', 'sig-1.done');
        savedErrorHandlers[0](new Error('stale'));
        assert.equal(events.length, 0);
        fakeWatchers[1].cb('rename', 'sig-1.done');
        assert.equal(events.length, 1);
        sub.unsubscribe();
        hubB.close();
      } finally {
        fs.watch = origWatch;
        fs.lstatSync = origLstat;
      }
    });

    await t.test('7c. server.close() 中止在途等待', async () => {
      const closeHub = createWaitHub({ signalsDir });
      try {
        const closeServer = await createWaitTestServer(tmpDir, {
          ipc: { async callWithMeta() { return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-close', status: 'running', updatedAt: 1 } } }; } },
          waitHub: closeHub,
          waitSlowTickMs: 200,
        });
        const closeWaitP = closeServer.handleMessage({
          jsonrpc: '2.0', id: 22, method: 'tools/call',
          params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r-close' }], timeoutSec: 30 } },
        });
        await new Promise((r) => setTimeout(r, 30));
        closeServer.close();
        assert.equal(await closeWaitP, null);
        assert.equal(closeHub.getSubscriberCount(), 0);
      } finally {
        closeHub.close();
      }
    });

    await t.test('7d. scanSignals 定点检查不调用 fs.readdirSync', () => {
      const origReaddir = fs.readdirSync;
      let readdirCalled = 0;
      fs.readdirSync = (...args) => { readdirCalled += 1; return origReaddir(...args); };
      try {
        const scanHub = createWaitHub({ signalsDir });
        fs.writeFileSync(path.join(signalsDir, 'targeted-1.done'), JSON.stringify({ v: 1, runId: 'targeted-1', status: 'completed', endedAt: Date.now() }), 'utf8');
        const found = scanHub.scanSignals(new Set(['targeted-1', 'missing-2']));
        assert.equal(found.has('targeted-1'), true);
        assert.equal(found.has('missing-2'), false);
        assert.equal(readdirCalled, 0);
        scanHub.close();
      } finally {
        fs.readdirSync = origReaddir;
      }
    });
  });
});

test('8. 终返 advisories 白名单重建剥离嵌套字段（active_case_overlap & worktree_buffer_full）与 sessionRoot 透传', async () => {
  await withWaitTestDir('ovsr-wait-adv-v4-', async ({ tmpDir, signalsDir }) => {
    const sessionWsDir = path.join(tmpDir, 'session-ws');
    fs.mkdirSync(sessionWsDir, { recursive: true });
    const seenReqs = [];
    const srServer = await createWaitTestServer(tmpDir, {
      init: false,
      ipc: {
        async callWithMeta(req) {
          seenReqs.push(req);
          if (req.op === 'dispatch') {
            return {
              writeDispatched: true,
              aborted: false,
              result: {
                ok: true,
                data: {
                  accepted: true,
                  runId: 'run-sr-1',
                  caseId: 'case-sr-1',
                  requestId: req.input.requestId,
                  status: 'completed',
                  advisories: [
                    { code: 'active_case_overlap', projectIds: ['proj-1'], extra: 'stripped' },
                    { code: 'worktree_buffer_full', projectIds: ['proj-1'], contacts: [{ runId: 'leak' }] },
                    { code: 'bogus_code', projectIds: ['proj-1'] },
                  ],
                },
              },
            };
          }
          if (req.input.view === 'request') {
            return { writeDispatched: false, aborted: false, result: { ok: true, data: { accepted: true, runId: 'run-sr-1', caseId: 'case-sr-1', requestId: req.input.requestId, status: 'completed' } } };
          }
          return { writeDispatched: false, aborted: false, result: { ok: true, data: { runId: 'run-sr-1', status: 'completed', updatedAt: 1 } } };
        },
      },
      waitHub: createWaitHub({ signalsDir }),
    });
    const srInput = new PassThrough();
    const srOutput = new PassThrough();
    const srResponses = [];
    const srRl = readline.createInterface({ input: srOutput, crlfDelay: Infinity });
    srRl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'roots/list') {
        srInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: `file:///${sessionWsDir.replace(/\\/g, '/')}` }] } })}\n`);
      } else {
        srResponses.push(msg);
      }
    });
    const srTransport = srServer.attachStdio({ input: srInput, output: srOutput });
    srInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } } } })}\n`);
    await srTransport.waitIdle();
    srInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'sr-test', method: 'tools/call', params: { name: 'overseer_submit_wait', arguments: { requestId: 'req-sr-1', profile: 'gpt-expert', prompt: 'hi', timeoutSec: 1 } } })}\n`);
    await srTransport.waitIdle();
    const srResp = srResponses.find((m) => m.id === 'sr-test');
    assert.equal(srResp.result.structuredContent.ok, true);
    assert.equal(seenReqs[0].sessionRoot.toLowerCase(), sessionWsDir.toLowerCase());
    assert.deepEqual(srResp.result.structuredContent.data.advisories, [
      { code: 'active_case_overlap', projectIds: ['proj-1'] },
      { code: 'worktree_buffer_full', projectIds: ['proj-1'] },
    ]);
    srTransport.close();
    srRl.close();
    srServer.close();
  });
});
