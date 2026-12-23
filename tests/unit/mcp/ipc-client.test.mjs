// tests/unit/mcp/ipc-client.test.mjs — IPC 客户端纯内存 mock fetch 单测（零真实 HTTP / 零子进程）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fetchBoundedText } from '../../../src/ctl/errors.mjs';
import { probeDescriptorHealthStep, requestReload } from '../../../src/ctl/sidecar-client.mjs';
import { createIpcClient } from '../../../src/mcp/ipc-client.mjs';
import { ContractError, ERROR_CODES, IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { MCP_WAIT_OPS } from '../../../src/shared/wait.mjs';
import { withTempDir } from '../../support/env.mjs';

const ACTOR = { subject: 'desktop:1', conversationId: '1' };

function writeV4Desc(dir, { instanceId = 'i1', port = 43210 } = {}) {
  const descPath = path.join(dir, 'sidecar-ipc.json');
  fs.writeFileSync(
    descPath,
    JSON.stringify({ ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId, port }),
    'utf8',
  );
  return descPath;
}

test('1. 离线/禁传 op/旧代 v2.x 忙态零透传、v4 免 Bearer 携带头与 sessionRoot/结构化错误透传', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-basic-');
  const descPath = path.join(tmpDir, 'sidecar-ipc.json');

  // 1a) 缺描述符且禁懒拉起：writeDispatched === false，零 fetch
  let fetchCount = 0;
  const offlineClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error('不应发起 fetch');
    },
  });
  const missRes = await offlineClient.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-miss', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(missRes.writeDispatched, false);
  assert.equal(missRes.result.ok, false);
  assert.equal(missRes.result.error.code, ERROR_CODES.SIDECAR_OFFLINE);
  assert.equal(fetchCount, 0);

  // 1b) wait / submit_wait 严禁作为 /v1/call op
  for (const forbiddenOp of MCP_WAIT_OPS) {
    const badOp = await offlineClient.callWithMeta({ actor: ACTOR, op: forbiddenOp, input: {} });
    assert.equal(badOp.writeDispatched, false);
    assert.equal(badOp.result.ok, false);
    assert.equal(badOp.result.error.code, ERROR_CODES.UNSUPPORTED);
  }

  // 1c) 旧代 v2.5/v2.6 描述符忙态拒绝透传 /v1/call（零 /v1/call fetch，抛 BUSY）
  for (const legacyVer of ['2.5.0', '2.6.0']) {
    fs.writeFileSync(
      descPath,
      JSON.stringify({ v: 1, version: legacyVer, instanceId: `i-old-${legacyVer}`, pid: process.pid, port: 43210, startedAt: 1, token: 't' }),
      'utf8',
    );
    let legacyCallHits = 0;
    const legacyClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      takeoverTimeoutMs: 200,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) {
          return {
            status: 200,
            ok: true,
            async text() {
              return JSON.stringify({ v: 1, version: legacyVer, instanceId: `i-old-${legacyVer}`, ready: true, draining: false, activeRuns: 1, activeSalons: 0 });
            },
          };
        }
        legacyCallHits += 1;
        throw new Error(`旧代 v${legacyVer} 严禁收到 /v1/call`);
      },
    });
    await assert.rejects(
      () => legacyClient.callWithMeta({ actor: ACTOR, op: 'dispatch', input: { requestId: `req-old-${legacyVer}`, projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' } }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );
    assert.equal(legacyCallHits, 0);
  }

  // 1d) v4 免 Bearer、携带 X-Overseer-Version 与 X-Overseer-Instance-Id，透传 sessionRoot 与结构化错误
  writeV4Desc(tmpDir, { instanceId: 'i-v4', port: 43312 });
  const sent = [];
  const v4Client = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async (_url, opts) => {
      sent.push({ headers: opts.headers, body: JSON.parse(opts.body) });
      return {
        status: 200,
        ok: true,
        async json() {
          return {
            ok: false,
            error: {
              code: ERROR_CODES.WORKSPACE_REQUIRED,
              message: 'missing root',
              reason: 'no_session_root',
              alternatives: ['projectPath'],
              next: 'none',
            },
          };
        },
      };
    },
  });
  const qRes = await v4Client.call({
    actor: ACTOR,
    op: 'query',
    input: { view: 'projects', includeActivity: true },
    sessionRoot: 'W:\\dev\\repo',
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers.Authorization, undefined, 'v4 不应携带 Bearer');
  assert.equal(sent[0].headers['X-Overseer-Version'], OVERSEER_VERSION);
  assert.equal(sent[0].headers['X-Overseer-Instance-Id'], 'i-v4');
  assert.equal(sent[0].body.sessionRoot, 'W:\\dev\\repo');
  assert.deepEqual(sent[0].body.input, { view: 'projects', includeActivity: true });
  assert.equal(qRes.ok, false);
  assert.equal(qRes.error.code, ERROR_CODES.WORKSPACE_REQUIRED);
  assert.equal(qRes.error.reason, 'no_session_root');
  assert.deepEqual(qRes.error.alternatives, ['projectPath']);

  const dRes = await v4Client.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'd-v4-1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    sessionRoot: 'W:\\dev\\repo',
  });
  assert.equal(sent.length, 2);
  assert.equal(dRes.writeDispatched, true);
  assert.equal(sent[1].body.sessionRoot, 'W:\\dev\\repo');
});

test('2. 响应体超时、流清理、health 超时、text() 兼容、外部取消隔离与 409 异常响应体语义', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-body-');
  writeV4Desc(tmpDir, { instanceId: 'i1', port: 43210 });

  // 2a) 远端 HTTP 409 正常解析：writeDispatched === true，不重试
  let r409Fetches = 0;
  const r409Client = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      r409Fetches += 1;
      return {
        status: 409,
        ok: false,
        async json() { return { ok: false, error: { code: 'STALE_CONTROL', message: 'remote 409', next: 'refresh' } }; },
      };
    },
  });
  const r409 = await r409Client.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-r409', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(r409.writeDispatched, true);
  assert.equal(r409.result.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(r409Fetches, 1);

  // 2b) 响应体挂起超时：不调用已锁定流 body.cancel()，安全 cancel 未锁定残余流
  let unlockedCancelled = 0;
  let lockedCancelled = 0;
  let hangFetches = 0;
  const bodyHangClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    callTimeoutMs: 40,
    fetchImpl: async (_url, opts) => {
      hangFetches += 1;
      const isLockedCase = hangFetches === 1;
      return {
        status: 200,
        ok: true,
        body: {
          locked: isLockedCase,
          async cancel() {
            if (isLockedCase) lockedCancelled += 1;
            else unlockedCancelled += 1;
          },
        },
        json: () => new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('body-aborted')), { once: true });
        }),
      };
    },
  });
  const hangLocked = await bodyHangClient.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-hang-1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(hangLocked.writeDispatched, true);
  assert.equal(hangLocked.result.ok, false);
  assert.equal(lockedCancelled, 0, '严禁对已锁定流调用 body.cancel()');

  const hangUnlocked = await bodyHangClient.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-hang-2', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(hangUnlocked.writeDispatched, true);
  assert.equal(unlockedCancelled, 1, '未锁定残余流应安全 cancel 清理');

  // 2c) 仅含 text() 响应替身兼容
  const textOnlyClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      async text() { return JSON.stringify({ ok: true, data: { runId: 'r-text' } }); },
    }),
  });
  const textRes = await textOnlyClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'status', runId: 'r-text' } });
  assert.equal(textRes.result.ok, true);
  assert.equal(textRes.result.data.runId, 'r-text');

  // 2d) 外部取消禁止重试；health 响应体受超时保护
  let cancelReadCalls = 0;
  const cancelCtl = new AbortController();
  const cancelReadClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    callTimeoutMs: 500,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      cancelReadCalls += 1;
      setTimeout(() => cancelCtl.abort(), 15);
      opts.signal.addEventListener('abort', () => reject(new Error('ext-cancel')), { once: true });
    }),
  });
  const cRes = await cancelReadClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'status', runId: 'r1' } }, { signal: cancelCtl.signal });
  assert.equal(cRes.aborted, true);
  assert.equal(cancelReadCalls, 1);

  const healthHangClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    connectTimeoutMs: 30,
    fetchImpl: async (_url, opts) => ({
      status: 200,
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('health-body-timeout')), { once: true });
      }),
    }),
  });
  const hRes = await healthHangClient.health();
  assert.equal(hRes.ok, false);
  assert.equal(hRes.error.code, ERROR_CODES.SIDECAR_OFFLINE);

  // 2e) HTTP 409 响应体超时/SyntaxError/网络中断均保留 STALE_CONTROL / refresh 与 writeDispatched:true
  for (const mode of ['timeout', 'syntax', 'network']) {
    let fetches = 0;
    const c409 = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      callTimeoutMs: 35,
      fetchImpl: async (_url, opts) => {
        fetches += 1;
        return {
          status: 409,
          ok: false,
          json: () => {
            if (mode === 'timeout') {
              return new Promise((_resolve, reject) => {
                opts.signal.addEventListener('abort', () => reject(new Error('409-hang')), { once: true });
              });
            }
            if (mode === 'syntax') return Promise.reject(new SyntaxError('bad json'));
            return Promise.reject(new TypeError('terminated'));
          },
        };
      },
    });
    const r = await c409.callWithMeta({
      actor: ACTOR,
      op: 'dispatch',
      input: { requestId: `req-409-${mode}`, projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(r.writeDispatched, true, `409-${mode}`);
    assert.equal(r.result.ok, false);
    assert.equal(r.result.error.code, ERROR_CODES.STALE_CONTROL, `409-${mode}`);
    assert.equal(r.result.error.next, 'refresh', `409-${mode}`);
    assert.equal(fetches, 1, `写操作 409-${mode} 严禁重试`);
  }

  // 2f) reader.cancel() 返回 rejected Promise 时零未处理拒绝
  const rejectCtrl = new AbortController();
  const rejPromise = fetchBoundedText(
    async () => ({
      status: 200,
      headers: new Headers(),
      body: {
        locked: false,
        getReader() {
          return {
            read() { return new Promise(() => {}); },
            cancel() { return Promise.reject(new TypeError('stream already closed')); },
          };
        },
      },
    }),
    'http://127.0.0.1:1/x',
    {},
    { timeoutMs: 500, signal: rejectCtrl.signal },
  );
  await new Promise((resolve) => setImmediate(resolve));
  rejectCtrl.abort();
  const rejRes = await rejPromise;
  assert.equal(rejRes.ok, false);
  assert.equal(rejRes.kind, 'aborted');
});

test('3. 只读重试/reconcileTimeoutMs/写前写中取消隔离与 15s 描述符缓存/409 切换', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-retry-');
  writeV4Desc(tmpDir, { instanceId: 'inst-1', port: 43210 });

  // 3a) 普通只读响应体网络中断重试 1 次；JSON SyntaxError 与 reconcile 不重试
  let netRetryCount = 0;
  const bodyNetClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      netRetryCount += 1;
      if (netRetryCount === 1) return { status: 200, ok: true, json: () => Promise.reject(new TypeError('socket terminated')) };
      return { status: 200, ok: true, json: async () => ({ ok: true, data: { runId: 'r-ok', status: 'completed' } }) };
    },
  });
  assert.equal((await bodyNetClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'status', runId: 'r-ok' } })).result.ok, true);
  assert.equal(netRetryCount, 2);

  let syntaxCount = 0;
  const bodySyntaxClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      syntaxCount += 1;
      return { status: 200, ok: true, json: () => Promise.reject(new SyntaxError('Unexpected token <')) };
    },
  });
  assert.equal((await bodySyntaxClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'status', runId: 'r-bad' } })).result.ok, false);
  assert.equal(syntaxCount, 1);

  // 3b) reconcileTimeoutMs 独立超时与零重试 + case(close) 409 零重试
  let recTimeoutCalls = 0;
  const recTimeoutClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    callTimeoutMs: 50,
    reconcileTimeoutMs: 120,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      recTimeoutCalls += 1;
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });
  const t0 = Date.now();
  const rTimeout = await recTimeoutClient.call({ actor: ACTOR, op: 'query', input: { view: 'reconcile', runId: 'run-1' } });
  assert.ok(Date.now() - t0 >= 90, 'reconcile 应使用 reconcileTimeoutMs');
  assert.equal(rTimeout.ok, false);
  assert.equal(recTimeoutCalls, 1);

  let recNetCalls = 0;
  const recNetClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      recNetCalls += 1;
      return { status: 200, ok: true, json: () => Promise.reject(new TypeError('reset mid-body')) };
    },
  });
  await recNetClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'reconcile', runId: 'r-rec' } });
  assert.equal(recNetCalls, 1);

  let closeCalls = 0;
  const closeClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      closeCalls += 1;
      return { status: 409, ok: false, async json() { return { ok: false, error: { code: 'STALE_CONTROL', message: '409', next: 'refresh' } }; } };
    },
  });
  const rClose = await closeClient.call({
    actor: ACTOR,
    op: 'case',
    input: { action: 'close', requestId: 'req-case-close-1', caseId: 'case-1', expectedRevision: 2 },
  });
  assert.equal(rClose.ok, false);
  assert.equal(closeCalls, 1);

  // 3c) 描述符 15s TTL 短缓存：只读命中、useCache:false 与写操作绕过、409 实例切换仅只读重试 1 次
  let nowMs = 10_000;
  let descOpens = 0;
  let fetchCalls = 0;
  const origOpen = fs.openSync;
  const openMock = t.mock.method(fs, 'openSync', (p, ...rest) => {
    if (String(p).toLowerCase().endsWith('sidecar-ipc.json')) descOpens += 1;
    return origOpen.call(fs, p, ...rest);
  });
  try {
    const cacheClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      now: () => nowMs,
      fetchImpl: async () => {
        fetchCalls += 1;
        if (fetchCalls === 5) {
          return {
            status: 409,
            ok: false,
            async json() {
              return { ok: false, error: { code: 'STALE_CONTROL', reason: 'instance_mismatch', instanceMismatch: true, message: 'rotated', next: 'refresh' } };
            },
          };
        }
        return { status: 200, ok: true, async json() { return { ok: true, data: { hit: fetchCalls } }; } };
      },
    });
    assert.equal((await cacheClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'list' } }, { useCache: true, deadlineMs: performance.now() + 5000 })).result.ok, true);
    const firstOpens = descOpens;
    assert.equal(firstOpens, 1);
    nowMs += 3_000;
    assert.equal((await cacheClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'list' } }, { useCache: true })).result.ok, true);
    assert.equal(descOpens, firstOpens, '只读轮询 15s 内应复用描述符缓存');
    await cacheClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'list' } }, { useCache: false });
    assert.ok(descOpens > firstOpens, 'useCache:false 必须绕过描述符缓存');
    const afterFinalOpens = descOpens;
    assert.equal((await cacheClient.call({ actor: ACTOR, op: 'dispatch', input: { requestId: 'req-w1', projectId: 'dev', purpose: 'research', prompt: 'hi' } })).ok, true);
    assert.ok(descOpens > afterFinalOpens, '写操作必须绕过描述符缓存');
    const switched = await cacheClient.call({ actor: ACTOR, op: 'board_list', input: {} });
    assert.equal(switched.ok, true);
    assert.equal(switched.data.hit, 6);
  } finally {
    openMock.mock.restore();
  }

  // 3d) 写前取消（zero fetch）与写中取消（隔离外部 abort 等写完成且不重试）
  let midWriteDone = false;
  let midWriteFetches = 0;
  const preCancelCtl = new AbortController();
  preCancelCtl.abort();
  const midCancelCtl = new AbortController();
  const writeCancelClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => {
      midWriteFetches += 1;
      await new Promise((r) => setTimeout(r, 15));
      midCancelCtl.abort();
      await new Promise((r) => setTimeout(r, 15));
      midWriteDone = true;
      return {
        status: 200,
        ok: true,
        json: async () => ({ ok: true, data: { runId: 'r-mid', requestId: 'req-mid', status: 'running' } }),
      };
    },
  });
  const preRes = await writeCancelClient.callWithMeta(
    { actor: ACTOR, op: 'dispatch', input: { requestId: 'req-pre', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' } },
    { signal: preCancelCtl.signal, respectExternalAbort: false },
  );
  assert.equal(preRes.writeDispatched, false);
  assert.equal(preRes.aborted, true);
  assert.equal(midWriteFetches, 0);

  const midRes = await writeCancelClient.callWithMeta(
    { actor: ACTOR, op: 'dispatch', input: { requestId: 'req-mid', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' } },
    { signal: midCancelCtl.signal, respectExternalAbort: false, suppressRetry: true },
  );
  assert.equal(midWriteDone, true);
  assert.equal(midRes.writeDispatched, true);
  assert.equal(midRes.result.ok, true);
  assert.equal(midWriteFetches, 1);
});

test('4. redirect:manual、2 MiB 响应字节上限、缓存未命中单次 statSync 与 probeDescriptorHealthStep', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-b6-');
  const descPath = writeV4Desc(tmpDir, { instanceId: 'inst-b6', port: 45123 });

  // 4a) redirect:manual + 302 取消响应体、写请求不重发且 writeDispatched=true
  let redirInit = null;
  let redirCancelled = false;
  let redirHits = 0;
  const redirClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async (_url, init) => {
      redirHits += 1;
      redirInit = init;
      return {
        status: 302,
        headers: new Headers({ 'x-overseer-instance-id': 'inst-b6' }),
        body: { locked: false, async cancel() { redirCancelled = true; } },
      };
    },
  });
  const redirWrite = await redirClient.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-b6-redir', projectId: 'dev', purpose: 'research', prompt: 'hi' },
  });
  assert.equal(redirInit.redirect, 'manual');
  assert.equal(redirCancelled, true);
  assert.equal(redirHits, 1);
  assert.equal(redirWrite.writeDispatched, true);
  assert.equal(redirWrite.result.ok, false);
  assert.ok(redirWrite.result.error.message.includes('重定向'));

  // 4b) 流式超出 2 MiB 立即 cancel reader；Content-Length 超限直接 cancel body
  let streamCancelled = false;
  let chunksPulled = 0;
  const bigChunk = new Uint8Array(1024 * 1024).fill(0x61);
  const streamOversizeClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'x-overseer-instance-id': 'inst-b6' }),
      body: {
        locked: false,
        getReader() {
          return {
            async read() {
              chunksPulled += 1;
              if (chunksPulled <= 5) return { done: false, value: bigChunk };
              return { done: true, value: undefined };
            },
            async cancel() { streamCancelled = true; },
          };
        },
      },
    }),
  });
  const overRead = await streamOversizeClient.callWithMeta({ actor: ACTOR, op: 'query', input: { view: 'list' } });
  assert.equal(overRead.result.ok, false);
  assert.equal(overRead.result.error.code, ERROR_CODES.TOO_LARGE);
  assert.equal(streamCancelled, true);
  assert.equal(chunksPulled, 3);

  let clCancelled = false;
  let clReaderCalled = false;
  const clOversizeClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'content-length': String(3 * 1024 * 1024), 'x-overseer-instance-id': 'inst-b6' }),
      body: {
        locked: false,
        async cancel() { clCancelled = true; },
        getReader() { clReaderCalled = true; throw new Error('不应进入 reader'); },
      },
    }),
  });
  const clWrite = await clOversizeClient.callWithMeta({
    actor: ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-b6-big', projectId: 'dev', purpose: 'research', prompt: 'hi' },
  });
  assert.equal(clWrite.result.ok, false);
  assert.equal(clWrite.result.error.code, ERROR_CODES.TOO_LARGE);
  assert.equal(clWrite.result.error.requestId, 'req-b6-big');
  assert.equal(clWrite.writeDispatched, true);
  assert.equal(clCancelled, true);
  assert.equal(clReaderCalled, false);

  // 4c) 未命中缓存与写操作仅由 readTrustedDescriptor stat 目录一次
  let statCalls = 0;
  const origStatSync = fs.statSync;
  const statMock = t.mock.method(fs, 'statSync', (p, ...rest) => {
    const s = String(p).toLowerCase();
    if (s === tmpDir.toLowerCase() || s === descPath.toLowerCase()) statCalls += 1;
    return origStatSync.call(fs, p, ...rest);
  });
  try {
    const statClient = createIpcClient({
      dataDir: tmpDir,
      lazyStart: false,
      fetchImpl: async () => ({ status: 200, ok: true, async text() { return JSON.stringify({ ok: true, data: {} }); } }),
    });
    assert.equal((await statClient.call({ actor: ACTOR, op: 'query', input: { view: 'list' } })).ok, true);
    assert.equal(statCalls, 1);
    statCalls = 0;
    assert.equal((await statClient.call({ actor: ACTOR, op: 'dispatch', input: { requestId: 'req-b6-stat', projectId: 'dev', purpose: 'research', prompt: 'hi' } })).ok, true);
    assert.equal(statCalls, 1);
  } finally {
    statMock.mock.restore();
  }

  // 4d) probeDescriptorHealthStep 单步探测契约
  const sameStep = await probeDescriptorHealthStep({
    dataDirOverride: tmpDir,
    avoidInstanceId: 'inst-b6',
    fetchImpl: async () => { throw new Error('同实例不应发起 health 请求'); },
  });
  assert.equal(sameStep.status, 'same_instance');

  const readyStep = await probeDescriptorHealthStep({
    dataDirOverride: tmpDir,
    avoidInstanceId: 'inst-old',
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'x-overseer-instance-id': 'inst-b6', 'x-overseer-version': OVERSEER_VERSION }),
      async text() {
        return JSON.stringify({
          ok: true,
          ipcMajor: IPC_MAJOR,
          features: [...IPC_FEATURES],
          version: OVERSEER_VERSION,
          instanceId: 'inst-b6',
          port: 45123,
          ready: true,
          draining: false,
          activeRuns: 0,
          activeCases: 0,
          waitingCases: 0,
        });
      },
    }),
  });
  assert.equal(readyStep.status, 'ready');
  assert.equal(readyStep.descriptor.instanceId, 'inst-b6');

  const abortCtrl = new AbortController();
  abortCtrl.abort();
  assert.equal((await probeDescriptorHealthStep({ dataDirOverride: tmpDir, signal: abortCtrl.signal })).status, 'aborted');
});

test('5. TD-P2-6：requestReload 与 readHealth（health/ensureReadySidecar）透传 AbortSignal', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-sig-');
  const desc = {
    ipcMajor: IPC_MAJOR,
    features: [...IPC_FEATURES],
    version: OVERSEER_VERSION,
    instanceId: 'inst-sig-1',
    port: 45124,
  };
  fs.writeFileSync(path.join(tmpDir, 'sidecar-ipc.json'), JSON.stringify(desc), 'utf8');

  // requestReload 接收并透传 signal 给底层 fetch
  const reloadCtrl = new AbortController();
  let reloadSeenSignal = null;
  const reloadPromise = requestReload(desc, {
    signal: reloadCtrl.signal,
    timeoutMs: 5_000,
    fetchImpl: (_url, init) => {
      reloadSeenSignal = init?.signal ?? null;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  reloadCtrl.abort();
  const reloadRes = await reloadPromise;
  assert.equal(reloadRes.ok, false);
  assert.equal(reloadRes.aborted, true);
  assert.equal(reloadRes.reloadState, 'unknown');
  assert.equal(reloadSeenSignal?.aborted, true);

  // 预先取消信号时 fetch 零调用且 reloadState 诚实报告 not_attempted
  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortFetchCalls = 0;
  const preAbortedReload = await requestReload(desc, {
    signal: preAborted.signal,
    timeoutMs: 5_000,
    fetchImpl: () => {
      preAbortFetchCalls += 1;
      throw new Error('预先取消后不得调用 fetch');
    },
  });
  assert.equal(preAbortFetchCalls, 0);
  assert.equal(preAbortedReload.ok, false);
  assert.equal(preAbortedReload.aborted, true);
  assert.equal(preAbortedReload.reloadState, 'not_attempted');

  // ipcClient.health({ signal }) 透传 signal 至 readHealth
  const healthCtrl = new AbortController();
  let healthSeenSignal = null;
  const client = createIpcClient({
    dataDir: tmpDir,
    lazyStart: false,
    fetchImpl: (_url, init) => {
      healthSeenSignal = init?.signal ?? null;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  const healthPromise = client.health({ signal: healthCtrl.signal });
  healthCtrl.abort();
  const healthRes = await healthPromise;
  assert.equal(healthRes.ok, false);
  assert.ok(healthSeenSignal instanceof AbortSignal);
  assert.equal(healthSeenSignal.aborted, true);

  // ensureReadySidecar（首触健康探测）在 lazyStart=true 时同样透传 signal
  const callCtrl = new AbortController();
  let probeSeenSignal = null;
  const callClient = createIpcClient({
    dataDir: tmpDir,
    lazyStart: true,
    sidecarEntryPath: path.join(tmpDir, 'fake-sidecar.mjs'),
    spawnImpl: () => { throw new Error('取消后不得拉起 Sidecar'); },
    fetchImpl: (url, init) => {
      if (String(url).endsWith('/v1/health')) {
        probeSeenSignal = init?.signal ?? null;
      }
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  const callPromise = callClient.call({ actor: ACTOR, op: 'query', input: { view: 'reconcile', runId: 'r-sig' } }, { signal: callCtrl.signal });
  callCtrl.abort();
  const callRes = await callPromise;
  assert.equal(callRes.ok, false);
  assert.ok(probeSeenSignal instanceof AbortSignal);
  assert.equal(probeSeenSignal.aborted, true);
});
