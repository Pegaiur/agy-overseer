// tests/integration/ipc/mcp-ipc.test.mjs — MCP 真实本地 HTTP 流式取消/超限、唯一旧代 ipcMajor:3 接管协同与真实 Store/Service 衔接测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { reloadSidecar as ctlReloadSidecar } from '../../../src/ctl/sidecar-client.mjs';
import { createIpcClient } from '../../../src/mcp/ipc-client.mjs';
import { createPeerMcpServer } from '../../../src/mcp/peer-server.mjs';
import { ContractError, ERROR_CODES, IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION, parseInput } from '../../../src/shared/contract.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { delay, waitFor, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createMcpHarness } from '../../support/harness/mcp.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

test('1. 旧代 ipcMajor: 3 识别与接管：免 Bearer 探 health、阻断缺失 awaitingSalons（含 ctl reloadSidecar）、空闲 202 接管至 v4', async (t) => {
  const tmpRoot = withTempDir(t, 'ovsr-ipc-v3-legacy-');
  const descPath = path.join(tmpRoot, 'sidecar-ipc.json');
  const v3Desc = { ipcMajor: 3, features: ['workspace_v3', 'salons_v1'], version: '2.6.0', instanceId: 'v3-old-1', port: 44321 };
  fs.writeFileSync(descPath, JSON.stringify(v3Desc), 'utf8');

  // 1a) awaitingSalons > 0：免 Bearer 探测、不透传 /v1/call、直接返 BUSY
  const healthHeaders = [];
  let v3CallHits = 0;
  const busyV3Client = createIpcClient({
    dataDir: tmpRoot,
    lazyStart: false,
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/v1/health')) {
        healthHeaders.push(opts.headers);
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({
              ok: true,
              ipcMajor: 3,
              features: ['workspace_v3', 'salons_v1'],
              version: '2.6.0',
              instanceId: 'v3-old-1',
              port: 44321,
              ready: true,
              draining: false,
              activeRuns: 0,
              activeSalons: 0,
              awaitingSalons: 1,
            });
          },
        };
      }
      v3CallHits += 1;
      throw new Error('严禁向旧 v3 /v1/call 透传 v4 业务调用');
    },
  });
  await assert.rejects(
    () => busyV3Client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'case_list' } }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
  );
  assert.equal(v3CallHits, 0);
  assert.equal(healthHeaders[0].Authorization, undefined, '旧代 v3 health 探测必须免 Bearer');

  // 1b) 缺失 awaitingSalons 字段时严禁按 0 放行自动轮换（ipc-client 与 ctl reloadSidecar 均阻断）
  let v3MissingReloadHits = 0;
  let v3MissingCallHits = 0;
  const missingAwaitingClient = createIpcClient({
    dataDir: tmpRoot,
    lazyStart: false,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/health')) {
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({
              ok: true,
              ipcMajor: 3,
              features: ['workspace_v3', 'salons_v1'],
              version: '2.6.0',
              instanceId: 'v3-old-1',
              port: 44321,
              ready: true,
              draining: false,
              activeRuns: 0,
              activeSalons: 0,
            });
          },
        };
      }
      if (url.endsWith('/v1/admin/reload')) {
        v3MissingReloadHits += 1;
        throw new Error('严禁对缺失 awaitingSalons 的 v3 旧代发送 reload');
      }
      v3MissingCallHits += 1;
      throw new Error('严禁向旧 v3 /v1/call 透传 v4 业务调用');
    },
  });
  await assert.rejects(
    () => missingAwaitingClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'case_list' } }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
  );
  assert.equal(v3MissingReloadHits, 0);
  assert.equal(v3MissingCallHits, 0);

  let ctlReloadHits = 0;
  const ctlBlocked = await ctlReloadSidecar({
    dataDirOverride: tmpRoot,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/health')) {
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({
              ok: true,
              ipcMajor: 3,
              features: ['workspace_v3'],
              version: '2.6.0',
              instanceId: 'v3-old-1',
              port: 44321,
              ready: true,
              draining: false,
              activeRuns: 0,
              activeSalons: 0,
              awaitingSalons: null,
            });
          },
        };
      }
      ctlReloadHits += 1;
      throw new Error('ctl reloadSidecar 严禁对缺失 awaitingSalons 的 v3 旧代发送 reload');
    },
  });
  assert.equal(ctlBlocked.ok, false);
  assert.equal(ctlBlocked.code, 'BUSY');
  assert.equal(ctlBlocked.reloadState, 'not_attempted');
  assert.equal(ctlReloadHits, 0);

  // 1c) 空闲 v3 接受 202 reload -> 有界接管至 v4 并解析 activeCases / waitingCases / activeRuns
  let spawnCount = 0;
  let v3ReloadHits = 0;
  const takeoverClient = createIpcClient({
    dataDir: tmpRoot,
    sidecarEntryPath: path.join(tmpRoot, 'fake-v4.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 20],
    spawnImpl: () => {
      spawnCount += 1;
      fs.writeFileSync(
        descPath,
        JSON.stringify({ ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'v4-new-1', port: 44322 }),
        'utf8',
      );
      return { pid: 12345, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44321/v1/health')) {
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({
              ok: true,
              ipcMajor: 3,
              features: ['workspace_v3'],
              version: '2.6.0',
              instanceId: 'v3-old-1',
              port: 44321,
              ready: true,
              draining: false,
              activeRuns: 0,
              activeSalons: 0,
              awaitingSalons: 0,
            });
          },
        };
      }
      if (url.includes(':44321/v1/admin/reload')) {
        v3ReloadHits += 1;
        fs.unlinkSync(descPath);
        return { status: 202, ok: true, async text() { return JSON.stringify({ ok: true, draining: true, instanceId: 'v3-old-1' }); } };
      }
      if (url.includes(':44322/v1/health')) {
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({
              ok: true,
              ipcMajor: IPC_MAJOR,
              features: [...IPC_FEATURES],
              version: OVERSEER_VERSION,
              instanceId: 'v4-new-1',
              port: 44322,
              ready: true,
              draining: false,
              activeRuns: 2,
              activeCases: 1,
              waitingCases: 3,
            });
          },
        };
      }
      return { status: 200, ok: true, async json() { return { ok: true, data: { cases: [] } }; } };
    },
  });
  const takenRes = await takeoverClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'case_list' } });
  assert.equal(takenRes.ok, true);
  assert.equal(v3ReloadHits, 1);
  assert.equal(spawnCount, 1);
  const h = await takeoverClient.health();
  assert.equal(h.ok, true);
  assert.equal(h.data.ipcMajor, IPC_MAJOR);
  assert.equal(h.data.activeRuns, 2);
  assert.equal(h.data.activeCases, 1);
  assert.equal(h.data.waitingCases, 3);
});

test('2. 真实 loopback HTTP：peer-server 在途请求遇 notifications/cancelled、stdin EOF 立即断开及重复 id 拒收', async (t) => {
  let reqCount = 0;
  let serverClosedEvents = 0;
  let markArrived = () => {};
  const resetArrival = () => new Promise((resolve) => { markArrived = resolve; });
  const releaseGate = createGate();
  t.after(() => releaseGate.release());

  const holdServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/peer-ask') {
      res.writeHead(404);
      res.end();
      return;
    }
    const seq = ++reqCount;
    req.resume();
    req.on('end', () => {
      markArrived();
      if (seq === 4) {
        releaseGate.hold().then(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { from: 'beta', answer: 'ok-after-dup-ping' } }));
        });
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) serverClosedEvents += 1;
    });
  });
  await new Promise((resolve) => holdServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => holdServer.close(resolve)));
  const { port } = holdServer.address();

  const openPeer = () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const frames = [];
    const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
    rl.on('line', (l) => frames.push(JSON.parse(l)));
    const srv = createPeerMcpServer({
      port,
      instanceId: 'inst-http-peer',
      runId: 'run-http-peer',
      peerToken: 'deadbeef',
      timeoutMs: 30_000,
      input,
      output,
    });
    srv.start();
    const close = () => {
      rl.close();
      srv.close();
    };
    t.after(close);
    return { input, frames, close };
  };

  // 2a) notifications/cancelled 精确中止在途 HTTP 连接且不回写结果帧
  const p1 = openPeer();
  let arrived = resetArrival();
  p1.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'beta', question: 'hang' } } })}\n`);
  await arrived;
  p1.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 101, reason: 'parent_cancelled' } })}\n`);
  await waitFor(() => serverClosedEvents >= 1, { timeoutMs: 1500, label: 'cancelled 断开连接' });
  assert.equal(p1.frames.some((f) => f.id === 101), false);
  p1.close();

  // 2b) stdin 关闭（EOF）立即中止在途 HTTP 连接
  const p2 = openPeer();
  arrived = resetArrival();
  p2.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'beta', question: 'eof' } } })}\n`);
  await arrived;
  p2.input.end();
  await waitFor(() => serverClosedEvents >= 2, { timeoutMs: 1500, label: 'EOF 断开连接' });
  p2.close();

  // 2c) 跨方法与同方法重复 id 在分派前拒收（-32600）且保留首请求取消句柄与正常完结能力
  const p3 = openPeer();
  arrived = resetArrival();
  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'beta', question: 'dup1' } } })}\n`);
  await arrived;
  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping', params: {} })}\n`);
  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'beta', question: 'dup2' } } })}\n`);
  await waitFor(() => p3.frames.filter((f) => f.id === 77 && f.error).length >= 2, { timeoutMs: 1500, label: '重复 id=77 拒收' });
  assert.ok(p3.frames.filter((f) => f.id === 77 && f.error).every((f) => f.error.code === -32600));
  assert.equal(p3.frames.some((f) => f.id === 77 && f.result), false);

  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 77 } })}\n`);
  await waitFor(() => serverClosedEvents >= 3, { timeoutMs: 1500, label: '重复 id 后取消首请求' });
  assert.equal(p3.frames.some((f) => f.id === 77 && f.result), false);

  arrived = resetArrival();
  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 78, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'beta', question: 'complete' } } })}\n`);
  await arrived;
  p3.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 78, method: 'ping', params: {} })}\n`);
  await waitFor(() => p3.frames.some((f) => f.id === 78 && f.error), { timeoutMs: 1500, label: '重复 ping id=78 拒收' });
  assert.equal(p3.frames.find((f) => f.id === 78 && f.error).error.code, -32600);
  releaseGate.release();
  await waitFor(() => p3.frames.some((f) => f.id === 78 && f.result), { timeoutMs: 1500, label: '首请求 id=78 完成' });
  assert.equal(p3.frames.find((f) => f.id === 78 && f.result).result.structuredContent.data.answer, 'ok-after-dup-ping');
  p3.close();
});

test('3. 真实 loopback HTTP：流式取消/超时零未处理拒绝与 2 MiB+1 B 超限在 200/409/503 下保留状态与投递语义', async (t) => {
  const tmpRoot = withTempDir(t, 'ovsr-ipc-http-rw-');
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const overBody = Buffer.alloc(2 * 1024 * 1024 + 1, 0x78);
  let mode = 'ok';
  let hits = 0;
  let streamStarted = () => {};
  let openStreamRes = null;

  const server = http.createServer((req, res) => {
    hits += 1;
    req.resume();
    req.on('end', () => {
      if (mode === 'stream') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-b6-rw' });
        openStreamRes = res;
        res.write('{"ok":true,"pad":"');
        streamStarted();
        return;
      }
      if (mode === 'over_200') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-b6-rw' });
        res.end(overBody);
        return;
      }
      if (mode === 'over_409_same') {
        res.writeHead(409, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-b6-rw' });
        res.end(overBody);
        return;
      }
      if (mode === 'over_409_mismatch') {
        res.writeHead(409, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-other' });
        res.end(overBody);
        return;
      }
      if (mode === 'over_503') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-b6-rw' });
        res.end(overBody);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-b6-rw' });
      res.end(JSON.stringify({ ok: true, data: { alive: true } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    openStreamRes?.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  fs.writeFileSync(
    path.join(tmpRoot, 'sidecar-ipc.json'),
    JSON.stringify({ ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'inst-b6-rw', port }),
    'utf8',
  );
  const actor = { subject: 'desktop:1', conversationId: '1' };
  const client = createIpcClient({ dataDir: tmpRoot, lazyStart: false });

  // 3a) 流式响应期间外部取消与超时均零未处理拒绝
  mode = 'stream';
  const abortCtrl = new AbortController();
  let startedPromise = new Promise((resolve) => { streamStarted = resolve; });
  const abortCall = client.callWithMeta({ actor, op: 'query', input: { view: 'list' } }, { signal: abortCtrl.signal, suppressRetry: true });
  await startedPromise;
  abortCtrl.abort(new Error('caller_cancel'));
  const abortRes = await abortCall;
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.result.ok, false);
  openStreamRes?.destroy();
  openStreamRes = null;

  startedPromise = new Promise((resolve) => { streamStarted = resolve; });
  const timeoutCall = client.callWithMeta({ actor, op: 'query', input: { view: 'list' } }, { timeoutMs: 80, suppressRetry: true });
  await startedPromise;
  const timeoutRes = await timeoutCall;
  assert.equal(timeoutRes.result.ok, false);
  openStreamRes?.destroy();
  openStreamRes = null;

  mode = 'ok';
  assert.equal((await client.callWithMeta({ actor, op: 'query', input: { view: 'list' } })).result.ok, true);

  // 3b) 2 MiB + 1 B 超限在 200/409/503 下均返回 TOO_LARGE，不重试并保留投递语义
  const cases = [
    { m: 'over_200', op: 'query', input: { view: 'list' }, http: '200', dispatched: true },
    { m: 'over_409_same', op: 'dispatch', input: { requestId: 'req-rw-409s', projectId: 'dev', purpose: 'research', prompt: 'hi' }, http: '409', dispatched: true },
    { m: 'over_409_mismatch', op: 'dispatch', input: { requestId: 'req-rw-409m', projectId: 'dev', purpose: 'research', prompt: 'hi' }, http: '409', dispatched: false },
    { m: 'over_503', op: 'query', input: { view: 'list' }, http: '503', dispatched: false },
    { m: 'over_503', op: 'dispatch', input: { requestId: 'req-rw-503w', projectId: 'dev', purpose: 'research', prompt: 'hi' }, http: '503', dispatched: true },
  ];
  for (const c of cases) {
    mode = c.m;
    hits = 0;
    const res = await client.callWithMeta({ actor, op: c.op, input: c.input });
    assert.equal(hits, 1, `${c.m}/${c.op} 超限不应静默重试`);
    assert.equal(res.result.ok, false, `${c.m}/${c.op}`);
    assert.equal(res.result.error.code, ERROR_CODES.TOO_LARGE, `${c.m}/${c.op}`);
    assert.equal(res.writeDispatched, c.dispatched, `${c.m}/${c.op} writeDispatched`);
    assert.ok(res.result.error.message.includes(`HTTP ${c.http}`), `${c.m}/${c.op} message=${res.result.error.message}`);
    if (c.op === 'dispatch') assert.equal(res.result.error.requestId, c.input.requestId);
  }

  await delay(40);
  assert.equal(unhandled.length, 0, `不应产生未处理拒绝：${unhandled.map(String).join('; ')}`);
});

test('4. 真实 Store/Service 经 MCP 查询：12 条 compact 列表 <=6 KiB 与盲审最终出口衔接', async (t) => {
  const BLIND_SECRET = 'BLIND_SECRET_REPORT_BODY_9988';
  const r2Gate = createGate();
  let r1Done = false;

  const h = createServiceHarness(t, {
    instanceId: 'inst-mcp-int',
    initialProjects: (baseDir) => ({ dev: { projectId: 'dev', root: path.join(baseDir, 'repo') } }),
    adapters: {
      'codex-gpt': { onStart: () => {} },
      'agy-acp': {
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'r1') {
            finish({ status: 'completed', reportText: `${BLIND_SECRET}\n${'甲'.repeat(120)}` });
            r1Done = true;
            return;
          }
          if (spec.memberId === 'r2') {
            await r2Gate.hold();
            finish({ status: 'completed', reportText: 'R2 盲审通过，无需修改。' });
            return;
          }
          finish({ status: 'completed', reportText: 'V1 交付完成' });
        },
      },
    },
  });
  h.registerBeforeDispose(() => r2Gate.release());
  const projRoot = path.join(h.rootDir, 'repo');
  fs.mkdirSync(projRoot, { recursive: true });

  const actor = { subject: 'desktop:conv-1', conversationId: 'conv-1' };
  for (let i = 1; i <= 12; i += 1) {
    const created = h.store.startCase({
      actor,
      kind: 'dispatch',
      input: parseInput('dispatch', {
        requestId: `req-cmp-${i}`,
        projectId: 'dev',
        profile: i % 2 === 0 ? 'gpt-expert' : 'worker',
        title: `任务标题 ${i} 用于测试分页预算`,
        prompt: 'p',
      }),
      project: { projectId: 'dev', root: projRoot },
      instanceId: 'inst-mcp-int',
    });
    h.store.settleRun({ runId: created.receipt.runId, instanceId: 'inst-mcp-int', status: 'completed', reason: 'done' });
    const curCase = h.store.getCase(created.receipt.caseId);
    if (curCase && curCase.state !== 'closed') {
      h.store.controlCase({
        actor,
        input: { action: 'close', requestId: `req-cmp-close-${i}`, caseId: curCase.id, expectedRevision: curCase.revision },
      });
    }
  }

  const mcp = await createMcpHarness(t, { ipc: { call: (req) => h.service.call(req) } });
  const listResp = await mcp.callTool('overseer_query', { view: 'list' });
  const listText = listResp.result.content[0].text;
  assert.ok(Buffer.byteLength(listText, 'utf8') <= 6144, `compact 列表字节数超限：${Buffer.byteLength(listText, 'utf8')}`);
  assert.deepEqual(JSON.parse(listText), listResp.result.structuredContent);

  // 盲审最终出口衔接：未齐卷零泄漏，齐卷后返回 broadcast / runs / content / hasMore / nextOffset
  const started = await h.caseEngine.startCase({
    input: {
      action: 'start',
      requestId: 'req-mcp-blind-1',
      template: 'review_loop',
      brief: '验证 MCP 盲审出口衔接',
      projectPath: projRoot,
      maxRuns: 4,
      maxReworks: 0,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  const caseId = started.receipt.caseId;
  await waitFor(
    () => r1Done && h.store.getCase(caseId, { viewer: 'internal_gather' })?.posts?.some((p) => p.kind === 'reply' && p.fromMember === 'r1'),
    { timeoutMs: 4000, label: 'r1 盲审 reply 落账' },
  );
  const r1ReplyPost = h.store.getCase(caseId, { viewer: 'internal_gather' }).posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');

  const cdMid = await mcp.callTool('overseer_query', { view: 'case_detail', caseId, projection: 'full' });
  assert.deepEqual(JSON.parse(cdMid.result.content[0].text), cdMid.result.structuredContent);
  assert.equal(cdMid.result.structuredContent.data.blindReviewPending, true);
  assertNoLeaks(cdMid.result.content[0].text, [BLIND_SECRET], '未公开 case_detail');

  const artMid = await mcp.callTool('overseer_query', { view: 'artifact', postId: r1ReplyPost.id, kind: 'report' });
  assert.deepEqual(JSON.parse(artMid.result.content[0].text), artMid.result.structuredContent);
  assert.equal(artMid.result.structuredContent.data.blindPending, true);
  assert.equal(artMid.result.structuredContent.data.content, null);
  assertNoLeaks(artMid.result.content[0].text, [BLIND_SECRET], '未公开 artifact(postId)');

  r2Gate.release();
  await h.assertIdle();

  const cdPub = await mcp.callTool('overseer_query', { view: 'case_detail', caseId, projection: 'full' });
  const cdPubJson = JSON.parse(cdPub.result.content[0].text);
  assert.deepEqual(cdPubJson, cdPub.result.structuredContent);
  assert.equal(cdPubJson.data.blindReviewPending, false);
  assert.ok(cdPubJson.data.posts.some((p) => p.kind === 'broadcast'));
  assert.equal(cdPubJson.data.runs.length, 3);

  const artPub = await mcp.callTool('overseer_query', { view: 'artifact', postId: r1ReplyPost.id, kind: 'report', offset: 0, limit: 32 });
  const artPubJson = JSON.parse(artPub.result.content[0].text);
  assert.deepEqual(artPubJson, artPub.result.structuredContent);
  assert.equal(artPubJson.data.blindPending, false);
  assert.ok(artPubJson.data.content.includes(BLIND_SECRET));
  assert.equal(artPubJson.data.hasMore, true);
  assert.ok(Number.isSafeInteger(artPubJson.data.nextOffset) && artPubJson.data.nextOffset > 0);
});
