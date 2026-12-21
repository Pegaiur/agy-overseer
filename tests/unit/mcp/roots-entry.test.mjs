// tests/unit/mcp/roots-entry.test.mjs — extractCallerContext、双向 roots/list 协商与 entry.mjs 内存单测（零子进程/HTTP）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildHostContext,
  createBoardReader,
  extractCallerContext,
  parseEntryArgs,
  resolveSidecarEntryPath,
} from '../../../src/mcp/entry.mjs';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createMcpHarness, makeInitReq } from '../../support/harness/mcp.mjs';

const ROOT_CONV = 'conv-root-12345678';

test('1. extractCallerContext 宽松提取会话标识、静默忽略未知 _meta 键与畸形入参', () => {
  assert.deepEqual(
    extractCallerContext({
      'antigravity.google/conversation_id': ROOT_CONV,
      'antigravity.google/root_conversation_id': ROOT_CONV,
      'x-future-unknown-meta': { nested: true },
    }),
    {
      conversationId: ROOT_CONV,
      rootConversationId: ROOT_CONV,
      parentConversationId: null,
    },
  );
  assert.deepEqual(
    extractCallerContext({
      'antigravity.google/conversation_id': 'conv-child-12345',
      'antigravity.google/parent_conversation_id': 'conv-parent-12345',
      'unknown.vendor/key': 'ignored',
    }),
    {
      conversationId: 'conv-child-12345',
      rootConversationId: null,
      parentConversationId: 'conv-parent-12345',
    },
  );
  assert.deepEqual(
    extractCallerContext({ 'antigravity.google/parent_conversation_id': 'conv-parent-12345' }),
    {
      conversationId: 'conv-parent-12345',
      rootConversationId: null,
      parentConversationId: 'conv-parent-12345',
    },
  );
  assert.deepEqual(extractCallerContext({ 'antigravity.google/conversation_id': '../bad', 'x-custom': 1 }), {
    conversationId: null,
    rootConversationId: null,
    parentConversationId: null,
  });
  assert.deepEqual(extractCallerContext(undefined, { hasMeta: false }), {
    conversationId: null,
    rootConversationId: null,
    parentConversationId: null,
  });
  assert.deepEqual(extractCallerContext(['bad'], { hasMeta: true }), {
    conversationId: null,
    rootConversationId: null,
    parentConversationId: null,
  });
});

test('2. 双向 roots/list：单根去重缓存、list_changed 失效、!listChanged 现拉、超时降级与断连零泄漏', async (t) => {
  // 2a) listChanged: true —— 大小写/斜杠去重、缓存命中与 notifications/roots/list_changed 失效
  const seenRoots = [];
  const mcpCached = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        seenRoots.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 200,
  });
  const h1 = mcpCached.attachStdio();
  h1.send(makeInitReq(1, { roots: { listChanged: true } }));
  const initResp = await h1.waitFrame((m) => m.id === 1);
  assert.equal(initResp.result.serverInfo.version, OVERSEER_VERSION);

  h1.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const rootsReq1 = await h1.waitFrame((m) => m.method === 'roots/list');
  h1.send({
    jsonrpc: '2.0',
    id: rootsReq1.id,
    result: { roots: [{ uri: 'file:///W:/dev/repos/demo-a' }, { uri: 'file:///w:/dev/repos/demo-a/' }] },
  });
  await h1.waitFrame((m) => m.id === 2);
  assert.equal(seenRoots[0]?.toLowerCase().includes('demo-a'), true);
  assert.equal(h1.transport.getPendingOutboundCount(), 0);

  h1.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  await h1.waitFrame((m) => m.id === 3);
  assert.equal(seenRoots.length, 2);
  assert.equal(seenRoots[1], seenRoots[0]);

  h1.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  h1.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const rootsReq2 = await h1.waitFrame((m) => m.method === 'roots/list');
  assert.notEqual(rootsReq2.id, rootsReq1.id);
  h1.send({
    jsonrpc: '2.0',
    id: rootsReq2.id,
    result: { roots: [{ uri: 'file:///W:/dev/repos/demo-a' }, { uri: 'file:///W:/dev/repos/demo-b' }] },
  });
  await h1.waitFrame((m) => m.id === 4);
  assert.equal(seenRoots[2], null);
  assert.equal(h1.transport.getPendingOutboundCount(), 0);
  h1.close();

  // 2b) !listChanged —— 按次现拉与空根返 null
  let rootsAskCount = 0;
  const freshRoots = [];
  const mcpFresh = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        freshRoots.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 200,
  });
  const h2 = mcpFresh.attachStdio();
  h2.send(makeInitReq(1, { roots: {} }));
  await h2.waitFrame((m) => m.id === 1);

  h2.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const r1 = await h2.waitFrame((m) => m.method === 'roots/list');
  rootsAskCount += 1;
  h2.send({ jsonrpc: '2.0', id: r1.id, result: { roots: [{ uri: 'file:///W:/dev/repos/one' }] } });
  await h2.waitFrame((m) => m.id === 2);

  h2.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const r2 = await h2.waitFrame((m) => m.method === 'roots/list');
  rootsAskCount += 1;
  h2.send({ jsonrpc: '2.0', id: r2.id, result: { roots: [] } });
  await h2.waitFrame((m) => m.id === 3);

  assert.equal(rootsAskCount, 2);
  assert.equal(freshRoots[0]?.toLowerCase().includes('one'), true);
  assert.equal(freshRoots[1], null);
  assert.equal(h2.transport.getPendingOutboundCount(), 0);
  h2.close();

  // 2c) 超时降级为 null 且零泄漏
  const timeoutRoots = [];
  const mcpTimeout = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        timeoutRoots.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 40,
  });
  const h3 = mcpTimeout.attachStdio();
  h3.send(makeInitReq(1, { roots: { listChanged: true } }));
  await h3.waitFrame((m) => m.id === 1);
  h3.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  await h3.waitFrame((m) => m.method === 'roots/list');
  await h3.waitFrame((m) => m.id === 2, 1000);
  assert.equal(timeoutRoots[0], null);
  assert.equal(h3.transport.getPendingOutboundCount(), 0);
  h3.close();

  // 2d) 在途关闭传输立即清空挂起请求
  const mcpClose = await createMcpHarness(t, {
    init: false,
    ipc: { async call() { return { ok: true, data: {} }; } },
    rootsTimeoutMs: 5000,
  });
  const h4 = mcpClose.attachStdio();
  h4.send(makeInitReq(1, { roots: { listChanged: true } }));
  await h4.waitFrame((m) => m.id === 1);
  h4.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  await h4.waitFrame((m) => m.method === 'roots/list');
  assert.equal(h4.transport.getPendingOutboundCount(), 1);
  h4.input.end();
  await h4.transport.waitIdle();
  assert.equal(h4.transport.getPendingOutboundCount(), 0);
  h4.close();
});

test('3. roots/list 单飞合并、在途 list_changed 重拉(限1次)、迟到帧静默丢弃、非法根判 null 与 sessionRoot 透传', async (t) => {
  // 3a) 并发单飞合并
  const sfRoots = [];
  const mcpSf = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        sfRoots.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 500,
  });
  const hSf = mcpSf.attachStdio();
  hSf.send(makeInitReq(1, { roots: { listChanged: true } }));
  await hSf.waitFrame((m) => m.id === 1);
  hSf.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  hSf.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const req1 = await hSf.waitFrame((m) => m.method === 'roots/list');
  hSf.send({ jsonrpc: '2.0', id: req1.id, result: { roots: [{ uri: 'file:///W:/dev/single-flight' }] } });
  await hSf.waitFrame((m) => m.id === 2);
  await hSf.waitFrame((m) => m.id === 3);
  assert.equal(hSf.allFrames.filter((m) => m.method === 'roots/list').length, 1);
  assert.equal(sfRoots.length, 2);
  assert.equal(sfRoots[0]?.toLowerCase().includes('single-flight'), true);
  assert.equal(sfRoots[1], sfRoots[0]);
  hSf.close();

  // 3b) 在途 list_changed 仅重拉 1 次并采用新代次根
  const retryRoots = [];
  const mcpRetry = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        retryRoots.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 500,
  });
  const hRetry = mcpRetry.attachStdio();
  hRetry.send(makeInitReq(1, { roots: { listChanged: true } }));
  await hRetry.waitFrame((m) => m.id === 1);
  hRetry.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const r1 = await hRetry.waitFrame((m) => m.method === 'roots/list');
  hRetry.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  hRetry.send({ jsonrpc: '2.0', id: r1.id, result: { roots: [{ uri: 'file:///W:/dev/old-stale' }] } });
  const r2 = await hRetry.waitFrame((m) => m.method === 'roots/list' && m.id !== r1.id);
  hRetry.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  hRetry.send({ jsonrpc: '2.0', id: r2.id, result: { roots: [{ uri: 'file:///W:/dev/fresh-gen' }] } });
  await hRetry.waitFrame((m) => m.id === 2);
  assert.equal(retryRoots[0]?.toLowerCase().includes('fresh-gen'), true);
  assert.equal(hRetry.transport.getPendingOutboundCount(), 0);
  hRetry.close();

  // 3c) 未知/迟到响应帧静默丢弃
  const mcpDrop = await createMcpHarness(t, {
    init: false,
    ipc: { async call() { return { ok: true, data: { activeCount: 0, runs: [], salons: [] } }; } },
    rootsTimeoutMs: 40,
  });
  const hDrop = mcpDrop.attachStdio();
  hDrop.send(makeInitReq(1, { roots: { listChanged: true } }));
  await hDrop.waitFrame((m) => m.id === 1);
  hDrop.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const timedOutReq = await hDrop.waitFrame((m) => m.method === 'roots/list');
  await hDrop.waitFrame((m) => m.id === 2, 1000);
  const frameCountBefore = hDrop.allFrames.length;
  hDrop.send({ jsonrpc: '2.0', id: 'unknown-resp-999', result: { roots: [] } });
  hDrop.send({ jsonrpc: '2.0', id: timedOutReq.id, result: { roots: [{ uri: 'file:///W:/dev/late' }] } });
  hDrop.send({ jsonrpc: '2.0', id: 'unknown-err-999', error: { code: -32000, message: 'late err' } });
  hDrop.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  await hDrop.waitFrame((m) => m.id === 3);
  assert.equal(hDrop.allFrames.length, frameCountBefore + 1);
  assert.equal(hDrop.allFrames.every((f) => !f.error), true);
  hDrop.close();

  // 3d) 混入 http:// 与 UNC 根项一律判 null
  const invalidRootsSeen = [];
  const mcpInv = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        invalidRootsSeen.push(req.sessionRoot ?? null);
        return { ok: true, data: { activeCount: 0, runs: [], salons: [] } };
      },
    },
    rootsTimeoutMs: 200,
  });
  const hInv = mcpInv.attachStdio();
  hInv.send(makeInitReq(1, { roots: {} }));
  await hInv.waitFrame((m) => m.id === 1);
  hInv.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const reqHttp = await hInv.waitFrame((m) => m.method === 'roots/list');
  hInv.send({ jsonrpc: '2.0', id: reqHttp.id, result: { roots: [{ uri: 'file:///W:/dev/valid' }, { uri: 'http://example.com/repo' }] } });
  await hInv.waitFrame((m) => m.id === 2);
  hInv.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'overseer_open_board', arguments: {} } });
  const reqUnc = await hInv.waitFrame((m) => m.method === 'roots/list' && m.id !== reqHttp.id);
  hInv.send({ jsonrpc: '2.0', id: reqUnc.id, result: { roots: [{ uri: 'file:///W:/dev/valid' }, { uri: 'file://server/share/repo' }] } });
  await hInv.waitFrame((m) => m.id === 3);
  assert.deepEqual(invalidRootsSeen, [null, null]);
  hInv.close();

  // 3e) overseer_submit_wait（省略 projectPath/projectId）透传 sessionRoot
  const submitSeen = [];
  const mcpSw = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        submitSeen.push(req);
        if (req.op === 'dispatch') {
          return { ok: true, data: { runId: 'run-sw-1', requestId: req.input.requestId, status: 'completed', reason: 'completed' } };
        }
        return { ok: true, data: { runId: 'run-sw-1', status: 'completed', reason: 'completed', updatedAt: Date.now() } };
      },
    },
    rootsTimeoutMs: 500,
    waitSlowTickMs: 30,
  });
  const hSw = mcpSw.attachStdio();
  hSw.send(makeInitReq(1, { roots: { listChanged: true } }));
  await hSw.waitFrame((m) => m.id === 1);
  hSw.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'overseer_submit_wait',
      arguments: { requestId: 'req-sw-root-1', purpose: 'research', profile: 'worker', prompt: 'check root forwarding' },
    },
  });
  const swRootsReq = await hSw.waitFrame((m) => m.method === 'roots/list');
  hSw.send({ jsonrpc: '2.0', id: swRootsReq.id, result: { roots: [{ uri: 'file:///W:/dev/submit-root' }] } });
  const swResp = await hSw.waitFrame((m) => m.id === 2, 2000);
  assert.equal(swResp.result.structuredContent.ok, true);
  assert.equal(submitSeen.find((c) => c.op === 'dispatch')?.sessionRoot?.toLowerCase().includes('submit-root'), true);
  hSw.close();

  // 3f) overseer_board_list 传入 projectPath 时仍探测并透传不同的 sessionRoot
  const boardSeen = [];
  const mcpBl = await createMcpHarness(t, {
    init: false,
    ipc: {
      async call(req) {
        boardSeen.push(req);
        return { ok: true, data: { runs: [], salons: [], workspaces: [] } };
      },
    },
    rootsTimeoutMs: 500,
  });
  const hBl = mcpBl.attachStdio();
  hBl.send(makeInitReq(1, { roots: { listChanged: true } }));
  await hBl.waitFrame((m) => m.id === 1);
  hBl.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'overseer_board_list', arguments: { projectPath: 'W:\\dev\\repos\\filter-target' } },
  });
  const blRootsReq = await hBl.waitFrame((m) => m.method === 'roots/list');
  hBl.send({ jsonrpc: '2.0', id: blRootsReq.id, result: { roots: [{ uri: 'file:///W:/dev/repos/session-focus' }] } });
  const blResp = await hBl.waitFrame((m) => m.id === 2, 2000);
  assert.equal(blResp.result.structuredContent.ok, true);
  assert.equal(boardSeen.length, 1);
  assert.equal(boardSeen[0].op, 'board_list');
  assert.equal(boardSeen[0].input.projectPath, 'W:\\dev\\repos\\filter-target');
  assert.equal(boardSeen[0].sessionRoot?.toLowerCase(), 'w:\\dev\\repos\\session-focus');
  assert.equal(hBl.transport.getPendingOutboundCount(), 0);
  hBl.close();
});

test('4. entry.mjs: 末尾裸参数缺值、buildHostContext 与 createBoardReader 常规读写边界', async (t) => {
  assert.deepEqual(parseEntryArgs(['--plugin-root', '--plugin-data', 'C:\\data']), {
    pluginRootArg: '',
    pluginDataArg: 'C:\\data',
  });
  assert.deepEqual(parseEntryArgs(['--plugin-root=C:\\plug', '--plugin-data']), {
    pluginRootArg: 'C:\\plug',
    pluginDataArg: '',
  });

  const tmpDir = withTempDir(t, 'ovsr-entry-');
  const plugDir = path.join(tmpDir, 'plugin');
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(path.join(plugDir, 'dist'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(plugDir, 'dist', 'board.html'), '<html>ok</html>', 'utf8');

  const host = buildHostContext({
    argv: [`--plugin-root=${plugDir}`, `--plugin-data=${dataDir}`],
    env: { AGY_OVERSEER_WORKER_ROLE: '   ' },
  });
  assert.equal(host.isWorkerEnv, false);
  assert.equal(host.hasPluginData, true);

  const hostWorker = buildHostContext({ argv: [], env: { AGY_OVERSEER_WORKER_ROLE: 'acp' } });
  assert.equal(hostWorker.isWorkerEnv, true);

  const strictReader = createBoardReader({ pluginRoot: plugDir }, { strictRelease: true });
  assert.equal(await strictReader(), '<html>ok</html>');

  const missingReader = createBoardReader({ pluginRoot: path.join(tmpDir, 'missing') }, { strictRelease: true });
  await assert.rejects(() => missingReader(), /dist\/board\.html/);

  assert.equal(
    resolveSidecarEntryPath({ pluginRoot: plugDir }, { strictRelease: true }),
    path.join(plugDir, 'runtime', 'run-sidecar.mjs'),
  );
  assert.equal(resolveSidecarEntryPath({ pluginRoot: '' }, { strictRelease: true }), '');
});
