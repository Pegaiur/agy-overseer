// Sidecar 本地 HTTP IPC 服务端集成测试：
// 覆盖 v4 IPC_MAJOR=4 免 Bearer、Origin/Host 防护、256 KiB 限制、错误脱敏、/v1/admin/reload 排空与断连兜底、
// activeHttpRequests 原子回滚、缺省 ifInstanceId 拦截、worktreeRetention 健康摘要与 /v1/peer-ask 校验。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES, IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { startIpc } from '../../../src/sidecar/ipc.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { delay, waitFor, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';

function httpRequest({ port, method, path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('1. startIpc v4 免 Bearer、响应头、Origin/Host 防护、256 KiB 限制、sessionRoot 透传与结构化错误字段', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-srv-');
  const secretSentinel = 'INTERNAL_SECRET_SENTINEL_XYZ';
  const seenCalls = [];
  const ipc = await startIpc({
    dataDir: tmpDir,
    instanceId: 'inst-1',
    service: {
      async call({ op, sessionRoot }) {
        seenCalls.push({ op, sessionRoot });
        if (op === 'throw_secret') throw new Error(`内部异常泄漏令牌测试 ${secretSentinel}`);
        if (op === 'structured_err') {
          throw new ContractError(ERROR_CODES.BUSY, '存在冲突任务', {
            requestId: 'req-struct-1',
            reason: 'active_conflict',
            projectId: 'proj-a',
            checkoutRoot: 'W:\\repo\\a',
            accepted: false,
            candidates: [{ projectId: 'proj-a' }],
            conflictingRunIds: ['run-1'],
            alternatives: ['worktree'],
          });
        }
        return { ok: true, data: { op, sessionRoot: sessionRoot ?? null } };
      },
      async drain({ ifInstanceId }) {
        return { draining: true, instanceId: ifInstanceId };
      },
    },
  });
  t.after(() => ipc.close());

  const desc = JSON.parse(fs.readFileSync(ipc.descriptorPath, 'utf8'));
  assert.equal(desc.ipcMajor, IPC_MAJOR);
  assert.deepEqual(desc.features, [...IPC_FEATURES]);
  assert.equal(desc.version, OVERSEER_VERSION);
  assert.equal(desc.instanceId, 'inst-1');
  assert.equal(desc.port, ipc.port);
  assert.equal(desc.token, undefined, 'v4 描述文件不应包含 token');

  const baseHeaders = { 'X-Overseer-Instance-Id': 'inst-1' };

  const hOk = await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: baseHeaders });
  assert.equal(hOk.status, 200);
  assert.equal(hOk.headers['x-overseer-version'], OVERSEER_VERSION);
  assert.equal(hOk.headers['x-overseer-instance-id'], 'inst-1');
  assert.equal(hOk.json.ipcMajor, IPC_MAJOR);
  assert.deepEqual(hOk.json.features, [...IPC_FEATURES]);
  assert.equal(hOk.json.version, OVERSEER_VERSION);
  assert.equal(hOk.json.instanceId, 'inst-1');
  assert.equal(hOk.json.ready, true);
  assert.equal(hOk.json.draining, false);

  assert.equal((await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: {} })).status, 200);

  const hWrongInst = await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: { 'X-Overseer-Instance-Id': 'inst-other' } });
  assert.equal(hWrongInst.status, 409);
  assert.equal(hWrongInst.json.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(hWrongInst.json.error.instanceMismatch, true);

  assert.equal((await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: { ...baseHeaders, Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: { ...baseHeaders, Host: 'evil.local:80' } })).status, 403);
  assert.equal((await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/unknown', headers: baseHeaders })).status, 404);
  assert.equal((await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/call', headers: baseHeaders })).status, 405);

  const oversized = JSON.stringify({ actor: { role: 'reader', subject: 's1', projectIds: [] }, op: 'open_board', input: { pad: 'x'.repeat(270 * 1024) } });
  assert.equal((await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/call', headers: { ...baseHeaders, 'Content-Type': 'application/json' }, body: oversized })).status, 413);

  const errCall = await httpRequest({
    port: ipc.port,
    method: 'POST',
    path: '/v1/call',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'throw_secret', input: {} }),
  });
  assert.equal(errCall.status, 500);
  assertNoLeaks(errCall.text, [secretSentinel], '/v1/call 异常响应');

  const rootCall = await httpRequest({
    port: ipc.port,
    method: 'POST',
    path: '/v1/call',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' }, sessionRoot: 'W:\\repo\\a' }),
  });
  assert.equal(rootCall.status, 200);
  assert.equal(rootCall.json.data.sessionRoot, 'W:\\repo\\a');
  assert.equal(seenCalls.at(-1).sessionRoot, 'W:\\repo\\a');

  const structErr = await httpRequest({
    port: ipc.port,
    method: 'POST',
    path: '/v1/call',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'structured_err', input: {} }),
  });
  assert.equal(structErr.status, 409);
  assert.equal(structErr.json.error.code, ERROR_CODES.BUSY);
  assert.equal(structErr.json.error.reason, 'active_conflict');
  assert.equal(structErr.json.error.projectId, 'proj-a');
  assert.equal(structErr.json.error.checkoutRoot, 'W:\\repo\\a');
  assert.equal(structErr.json.error.accepted, false);
  assert.deepEqual(structErr.json.error.candidates, [{ projectId: 'proj-a' }]);
  assert.deepEqual(structErr.json.error.conflictingRunIds, ['run-1']);
  assert.deepEqual(structErr.json.error.alternatives, ['worktree']);

  await ipc.close();
  assert.equal(fs.existsSync(path.join(tmpDir, 'sidecar-ipc.json')), false);
});

test('2. /v1/admin/reload 忙时拒 409 BUSY、空闲返回 202 并仅清理归属本实例的描述文件', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-reload-');
  let busy = true;
  let drainedCalled = false;
  const drainDone = createGate();

  const ipc = await startIpc({
    dataDir: tmpDir,
    instanceId: 'inst-reload',
    service: {
      async call() { return { ok: true, data: {} }; },
      async drain({ ifInstanceId }) {
        if (busy) throw new ContractError(ERROR_CODES.BUSY, '有未释放句柄');
        return { draining: true, instanceId: ifInstanceId };
      },
    },
    onDrainComplete: () => {
      drainedCalled = true;
      drainDone.enter();
    },
  });
  t.after(() => ipc.close());

  const headers = { 'X-Overseer-Instance-Id': 'inst-reload', 'Content-Type': 'application/json' };
  const rBusy = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/admin/reload', headers, body: JSON.stringify({ ifInstanceId: 'inst-reload' }) });
  assert.equal(rBusy.status, 409);
  assert.equal(rBusy.json.error.code, ERROR_CODES.BUSY);
  assert.equal(fs.existsSync(ipc.descriptorPath), true);

  busy = false;
  const rIdle = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/admin/reload', headers, body: JSON.stringify({ ifInstanceId: 'inst-reload' }) });
  assert.equal(rIdle.status, 202);
  assert.equal(rIdle.json.draining, true);
  await drainDone.entered;
  assert.equal(drainedCalled, true);
  assert.equal(fs.existsSync(ipc.descriptorPath), false);

  const ipc2 = await startIpc({
    dataDir: tmpDir,
    instanceId: 'inst-A',
    service: { call: async () => ({ ok: true, data: {} }), drain: async () => ({ draining: true, instanceId: 'inst-A' }) },
  });
  fs.writeFileSync(ipc2.descriptorPath, JSON.stringify({ v: 1, instanceId: 'inst-B', port: 9999, token: 't' }), 'utf8');
  await ipc2.close();
  assert.equal(JSON.parse(fs.readFileSync(ipc2.descriptorPath, 'utf8')).instanceId, 'inst-B');
});

test('3. startIpc 兜底异常日志脱敏，绝不泄漏原始异常或凭据到 stderr', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-errlog-');
  const stderrChunks = [];
  const writeMock = t.mock.method(process.stderr, 'write', (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  t.after(() => writeMock.mock.restore());

  let callSeq = 0;
  const ipc = await startIpc({
    dataDir: tmpDir,
    instanceId: 'inst-err-log',
    service: {
      async call() {
        callSeq += 1;
        if (callSeq === 1) {
          const e = new TypeError('RAW_SECRET_TOKEN_XYZ_DO_NOT_LOG');
          e.code = 'ETIMEDOUT';
          throw e;
        }
        const e = new Error('RAW_SECRET_TOKEN_UNKNOWN_DO_NOT_LOG');
        e.name = 'SecretCustomTokenErr';
        e.code = 'E_CUSTOM_SECRET_CODE';
        throw e;
      },
      async drain() { return { draining: true }; },
    },
  });
  t.after(() => ipc.close());

  const headers = { 'X-Overseer-Instance-Id': 'inst-err-log', 'Content-Type': 'application/json' };
  const res1 = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/call', headers, body: JSON.stringify({ actor: { role: 'reader', subject: 's1', projectIds: [] }, op: 'query', input: { view: 'projects' } }) });
  const res2 = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/call', headers, body: JSON.stringify({ actor: { role: 'reader', subject: 's1', projectIds: [] }, op: 'secret_custom_op_token', input: { view: 'projects' } }) });
  assert.equal(res1.status, 500);
  assert.equal(res2.status, 500);

  const joined = stderrChunks.join('');
  assert.match(joined, /stage=ipc_request op=query errType=TypeError code=ETIMEDOUT/);
  assert.match(joined, /stage=ipc_request op=call errType=UnknownError code=UNKNOWN/);
  assertNoLeaks(joined, [
    'RAW_SECRET_TOKEN_XYZ_DO_NOT_LOG',
    'RAW_SECRET_TOKEN_UNKNOWN_DO_NOT_LOG',
    'SecretCustomTokenErr',
    'E_CUSTOM_SECRET_CODE',
    'secret_custom_op_token',
  ], 'IPC stderr 脱敏日志');
});

test('4. /v1/admin/reload 拒绝重复并发重载且断连后 finishDrainOnce 兜底仅触发一次 onDrainComplete', async (t) => {
  // 4a) 重复并发重载
  const dirDup = withTempDir(t, 'ovsr-ipc-reload-dup-');
  const firstDrainGate = createGate();
  const dupDone = createGate();
  let drainCalls = 0;
  let dupCompleteCalls = 0;

  const ipcDup = await startIpc({
    dataDir: dirDup,
    instanceId: 'inst-dup-reload',
    service: {
      async call() { return { ok: true, data: {} }; },
      async drain({ ifInstanceId }) {
        drainCalls += 1;
        await firstDrainGate.hold();
        return { draining: true, instanceId: ifInstanceId };
      },
    },
    onDrainComplete: () => {
      dupCompleteCalls += 1;
      dupDone.enter();
    },
  });
  t.after(() => {
    firstDrainGate.release();
    return ipcDup.close();
  });

  const dupHeaders = { 'X-Overseer-Instance-Id': 'inst-dup-reload', 'Content-Type': 'application/json' };
  const req1 = httpRequest({ port: ipcDup.port, method: 'POST', path: '/v1/admin/reload', headers: dupHeaders, body: JSON.stringify({ ifInstanceId: 'inst-dup-reload' }) });
  await firstDrainGate.entered;
  const req2 = await httpRequest({ port: ipcDup.port, method: 'POST', path: '/v1/admin/reload', headers: dupHeaders, body: JSON.stringify({ ifInstanceId: 'inst-dup-reload' }) });
  assert.equal(req2.status, 409);
  assert.equal(req2.json.error.code, ERROR_CODES.BUSY);

  firstDrainGate.release();
  const res1 = await req1;
  assert.equal(res1.status, 202);
  assert.equal(res1.json.draining, true);
  await dupDone.entered;
  await delay(20);
  assert.equal(drainCalls, 1);
  assert.equal(dupCompleteCalls, 1);

  // 4b) 客户端异常断连兜底
  const dirAbort = withTempDir(t, 'ovsr-ipc-reload-abort-');
  const abortDrainGate = createGate();
  const abortDone = createGate();
  let abortCompleteCalls = 0;

  const ipcAbort = await startIpc({
    dataDir: dirAbort,
    instanceId: 'inst-drain-abort',
    service: {
      async call() { return { ok: true, data: {} }; },
      async drain({ ifInstanceId }) {
        await abortDrainGate.hold();
        return { draining: true, instanceId: ifInstanceId };
      },
    },
    onDrainComplete: () => {
      abortCompleteCalls += 1;
      abortDone.enter();
    },
  });
  t.after(() => {
    abortDrainGate.release();
    return ipcAbort.close();
  });

  const body = JSON.stringify({ ifInstanceId: 'inst-drain-abort' });
  const abortReq = http.request({
    host: '127.0.0.1',
    port: ipcAbort.port,
    method: 'POST',
    path: '/v1/admin/reload',
    headers: {
      'X-Overseer-Instance-Id': 'inst-drain-abort',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
    },
  });
  abortReq.on('error', () => {});
  abortReq.end(body);

  await abortDrainGate.entered;
  abortReq.destroy();
  await delay(25);
  abortDrainGate.release();

  await Promise.race([
    abortDone.entered,
    delay(1500).then(() => { throw new Error('onDrainComplete 未触发，疑似永久停在 draining'); }),
  ]);
  await delay(20);
  assert.equal(abortCompleteCalls, 1);
  assert.equal(fs.existsSync(ipcAbort.descriptorPath), false);
});

test('5. 同代取消 patch 级版本全等锁，health 透出脱敏 worktreeRetention，/v1/peer-ask 校验 instanceId 与 token', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ipc-v4-full-');
  const calledOps = [];
  const peerCalls = [];
  const completeSample = {
    v: 1,
    mode: 'observe',
    coverage: 'complete',
    capacity: 8,
    buckets: 3,
    fullBuckets: 2,
    overflowBuckets: 1,
    present: 30,
    cohort: 13,
    protected: 17,
    within: 11,
    overflow: 2,
    aboveCapacity: 11,
    protectedBy: { changed: 15, active: 0, investigate: 1, occupied: 1, legacy: 0, uncertain: 0 },
    other: { metadataOnly: 0, missingOnly: 0, directoryOnly: 0, unbound: 0, unattributed: 0 },
    reason: null,
  };

  const ipc = await startIpc({
    dataDir: tmpDir,
    instanceId: 'inst-v4-peer',
    service: {
      async call({ op }) { calledOps.push(op); return { ok: true, data: { op } }; },
      async drain({ ifInstanceId }) { return { draining: true, instanceId: ifInstanceId, waitingCases: 2 }; },
      getHealthCounts() { return { activeRuns: 1, activeCases: 2, waitingCases: 3 }; },
      getWorktreeRetentionHealth() { return completeSample; },
      async handlePeerAsk(payload) {
        peerCalls.push(payload);
        if (payload.peerToken === 'bad') {
          return { ok: false, error: { code: 'UNAUTHORIZED_PEER_TOKEN', message: 'bad token' } };
        }
        return { ok: true, reply: 'peer ok' };
      },
    },
  });
  t.after(() => ipc.close());

  const actor = { subject: 'app-root:1', canRead: true, canDispatch: true, canBoardAct: false, projectIds: ['dev'] };
  const baseHeaders = { 'X-Overseer-Instance-Id': 'inst-v4-peer', 'Content-Type': 'application/json' };
  for (const extraHeaders of [{}, { 'X-Overseer-Version': '4.0.1' }, { 'X-Overseer-Version': '4.1.0' }]) {
    const res = await httpRequest({
      port: ipc.port,
      method: 'POST',
      path: '/v1/call',
      headers: { ...baseHeaders, ...extraHeaders },
      body: JSON.stringify({ actor, op: 'dispatch', input: { requestId: 'req-v4-compat', projectId: 'dev', purpose: 'implement', prompt: 'compat', title: 'compat' } }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-overseer-version'], OVERSEER_VERSION);
    assert.equal(res.headers['x-overseer-instance-id'], 'inst-v4-peer');
  }

  const resWrongInst = await httpRequest({
    port: ipc.port,
    method: 'POST',
    path: '/v1/call',
    headers: { 'X-Overseer-Instance-Id': 'other-inst', 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor, op: 'dispatch', input: { requestId: 'req-bad-inst' } }),
  });
  assert.equal(resWrongInst.status, 409);
  assert.equal(resWrongInst.json.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(resWrongInst.json.error.instanceMismatch, true);
  assert.deepEqual(calledOps, ['dispatch', 'dispatch', 'dispatch']);

  const h = await httpRequest({ port: ipc.port, method: 'GET', path: '/v1/health', headers: { 'X-Overseer-Instance-Id': 'inst-v4-peer' } });
  assert.equal(h.status, 200);
  assert.equal(h.json.ipcMajor, 4);
  assert.equal(h.json.activeRuns, 1);
  assert.equal(h.json.activeCases, 2);
  assert.equal(h.json.waitingCases, 3);
  assert.deepEqual(h.json.worktreeRetention, completeSample);
  assertNoLeaks(h.json.worktreeRetention, ['runId', 'projectId', 'projectRoot', 'gitCommonDir', 'worktree', 'C:\\', 'D:\\', 'Error', 'stack'], 'health worktreeRetention');

  const badInst = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/peer-ask', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId: 'wrong-inst', runId: 'r1', peerToken: 't', to: 'm2', question: 'hi' }) });
  assert.equal(badInst.status, 409);
  assert.equal(badInst.json.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(peerCalls.length, 0);

  const badTok = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/peer-ask', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId: 'inst-v4-peer', runId: 'r1', peerToken: 'bad', to: 'm2', question: 'hi' }) });
  assert.equal(badTok.status, 401);
  assert.equal(badTok.json.error.code, 'UNAUTHORIZED_PEER_TOKEN');

  const okPeer = await httpRequest({ port: ipc.port, method: 'POST', path: '/v1/peer-ask', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId: 'inst-v4-peer', runId: 'r1', peerToken: 'good', to: 'm2', question: 'hi' }) });
  assert.equal(okPeer.status, 200);
  assert.deepEqual(okPeer.json, { ok: true, reply: 'peer ok' });
});

test('6. readJsonBody 挂起期间 activeHttpRequests 原子回滚 draining=false，且 HTTP reload 缺省 ifInstanceId 拒 409 STALE_CONTROL', async (t) => {
  const dirRace = withTempDir(t, 'ovsr-ipc-drain-race-');
  let drainCalls = 0;
  let completeCount = 0;
  const ipcRace = await startIpc({
    dataDir: dirRace,
    instanceId: 'inst-drain-race',
    idleTimeoutMs: 60_000,
    service: {
      async call({ op }) { return { ok: true, data: { op } }; },
      async drain({ ifInstanceId }) {
        drainCalls += 1;
        return { draining: true, instanceId: ifInstanceId };
      },
    },
    onDrainComplete: () => { completeCount += 1; },
  });
  t.after(() => ipcRace.close());

  const payload = JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  const callPromise = new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: ipcRace.port,
      method: 'POST',
      path: '/v1/call',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
        'X-Overseer-Instance-Id': 'inst-drain-race',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.write(payload.slice(0, 10));
    setTimeout(() => req.end(payload.slice(10)), 120);
  });

  await waitFor(() => ipcRace.getActiveHttpRequests() >= 1, { timeoutMs: 1000, intervalMs: 5, label: 'activeHttpRequests >= 1' });
  const idleAttempt = await ipcRace.tryBeginDrain({ excludeCurrentRequest: false });
  assert.equal(idleAttempt.ok, false);
  assert.equal(idleAttempt.code, ERROR_CODES.BUSY);
  assert.equal(ipcRace.isDraining(), false);
  assert.equal(drainCalls, 0);

  const reloadAttempt = await httpRequest({
    port: ipcRace.port,
    method: 'POST',
    path: '/v1/admin/reload',
    headers: { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-drain-race' },
    body: JSON.stringify({ ifInstanceId: 'inst-drain-race' }),
  });
  assert.equal(reloadAttempt.status, 409);
  assert.equal(reloadAttempt.json.error.code, ERROR_CODES.BUSY);
  assert.equal(ipcRace.isDraining(), false);
  assert.equal(completeCount, 0);
  assert.equal(fs.existsSync(ipcRace.descriptorPath), true);

  const callRes = await callPromise;
  assert.equal(callRes.status, 200);
  assert.equal(callRes.json.ok, true);

  // HTTP /v1/admin/reload 缺省或 null ifInstanceId 拒 409 STALE_CONTROL；内部空闲退出仍允许省略
  for (const body of [{}, { ifInstanceId: null }, { ifInstanceId: 'inst-other' }]) {
    const res = await httpRequest({
      port: ipcRace.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, ERROR_CODES.STALE_CONTROL);
    assert.equal(res.json.error.instanceMismatch, true);
  }
  assert.equal(drainCalls, 0);
  assert.equal(ipcRace.isDraining(), false);
  assert.equal((await ipcRace.tryBeginDrain({ excludeCurrentRequest: false })).ok, true);
  assert.equal(drainCalls, 1);
});
