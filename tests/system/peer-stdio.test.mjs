// 真实 stdio peer-server.mjs → HTTP /v1/peer-ask 轮内往返系统测试（零静态能力覆写、显式 Gate 握手）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../src/shared/workers.mjs';
import { REPO_ROOT, waitFor, withTempDir } from '../support/env.mjs';
import { createFakeDriver } from '../support/fakes/driver.mjs';
import { createGate } from '../support/gate.mjs';
import { createEngineHarness } from '../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };
const PEER_SERVER_SCRIPT = path.join(REPO_ROOT, 'src', 'mcp', 'peer-server.mjs');

function startPeerAskHttpServer(t, getEngine) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/peer-ask') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const result = await getEngine().handlePeerAsk(body);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: err?.message } }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const close = () => new Promise((r) => server.close(() => r()));
      t.after(close);
      resolve({ port: addr.port, close });
    });
  });
}

function spawnStdioMcpClient(mcpServerEntry) {
  const proc = spawn(mcpServerEntry.command, mcpServerEntry.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
  });
  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function call(method, params = {}) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function close() {
    return new Promise((resolve) => {
      try { rl.close(); } catch {}
      try { proc.stdin.end(); } catch {}
      if (proc.exitCode !== null || proc.killed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch {}
        resolve();
      }, 500);
      timer.unref?.();
      proc.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { proc, call, close };
}

test('真实 stdio peer-server.mjs：往返问答、预算不足 BUDGET_EXHAUSTED 与非白名单工具拒绝', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-sys-peer-rt-');
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(t, () => engineRef);
  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { inlinePeer: true } } }),
    { source: 'file' },
  );

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: inlineWorkersState,
    peerAskTimeoutMs: 5_000,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-test-1',
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            const mcpEntry = spec.mcpServers?.[0] ?? null;
            assert.ok(mcpEntry, 'inline 模式且满足全部条件时必须注入 ovsr-peer');
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            const client = spawnStdioMcpClient(mcpEntry);
            try {
              const init = await client.call('initialize', { protocolVersion: '2025-11-25' });
              assert.equal(init.result.serverInfo.name, 'ovsr-peer');
              const tools = await client.call('tools/list', {});
              assert.deepEqual(tools.result.tools.map((tool) => tool.name), ['ask_peer']);

              const okResp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '请返回契约字段' },
              });
              assert.equal(okResp.result.isError, false);
              assert.ok(okResp.result.structuredContent.reply.includes('INLINE_ANSWER_FROM_M2'));

              const exhaustedResp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '第二次应该额度不足' },
              });
              assert.equal(exhaustedResp.result.isError, true);
              assert.equal(exhaustedResp.result.structuredContent.error.code, 'BUDGET_EXHAUSTED');

              const badTool = await client.call('tools/call', { name: 'overseer_dispatch', arguments: {} });
              assert.equal(badTool.result.isError, true);
              assert.equal(badTool.result.structuredContent.error.code, 'UNSUPPORTED_TOOL');
            } finally {
              await client.close();
            }
            finish({ status: 'completed', reportText: '轮内问答完毕。\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          finish({ status: 'completed', reportText: 'INLINE_ANSWER_FROM_M2: schema v5' });
        },
      }),
    ],
  });
  engineRef = h.engine;

  const r1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inline-rt-1',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      peerMode: 'inline',
      maxRuns: 2,
      brief: '轮内往返测试',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle({ timeoutMs: 8_000 });
  const c1 = h.store.getCase(r1.receipt.caseId);
  assert.equal(c1.state, 'waiting');
  assert.equal(c1.reason, 'salon_completed');
  assert.equal(c1.remainingRuns, 0);
});

test('真实 stdio peer-server.mjs：目标忙速返 BUSY（显式 Gate 握手）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-sys-peer-busy-');
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(t, () => engineRef);
  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { inlinePeer: true } } }),
    { source: 'file' },
  );
  const m2BusyGate = createGate();
  t.after(() => {
    m2BusyGate.release();
  });

  let busyResp = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: inlineWorkersState,
    peerAskTimeoutMs: 5_000,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-test-1',
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            await m2BusyGate.entered;
            const client = spawnStdioMcpClient(spec.mcpServers[0]);
            try {
              await client.call('initialize', { protocolVersion: '2025-11-25' });
              busyResp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '目标忙速返' },
              });
            } finally {
              await client.close();
              m2BusyGate.release();
            }
            finish({ status: 'completed', reportText: 'done' });
            return;
          }
          await m2BusyGate.hold();
          finish({ status: 'completed', reportText: 'm2 busy done' });
        },
      }),
    ],
  });
  engineRef = h.engine;

  const rBusy = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inline-busy-1',
      template: 'consult',
      peerMode: 'inline',
      maxRuns: 5,
      brief: '目标忙测试',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle({ timeoutMs: 8_000 });
  const cBusy = h.store.getCase(rBusy.receipt.caseId);
  const m1BusyRun = cBusy.runs.find((r) => r.memberId === 'm1' && !r.input?.inline);
  assert.ok(m1BusyRun);
  assert.equal(m1BusyRun.status, 'completed', 'm1 应正常完成而非 mock_error');
  assert.ok(busyResp, '必须收到 ask_peer 的 BUSY 响应');
  assert.equal(busyResp.result.isError, true);
  assert.equal(busyResp.result.structuredContent.error.code, ERROR_CODES.BUSY);
});

test('真实 stdio peer-server.mjs：超时 PEER_TIMEOUT 且迟答仅归档 reply 不推进父任务', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-sys-peer-to-');
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(t, () => engineRef);
  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { inlinePeer: true } } }),
    { source: 'file' },
  );
  const lateChildGate = createGate();
  t.after(() => {
    lateChildGate.release();
  });
  let caseId = null;
  let timeoutResp = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: inlineWorkersState,
    peerAskTimeoutMs: 120,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-test-1',
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            const client = spawnStdioMcpClient(spec.mcpServers[0]);
            try {
              await client.call('initialize', { protocolVersion: '2025-11-25' });
              timeoutResp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '触发超时' },
              });
            } finally {
              await client.close();
            }
            lateChildGate.release();
            await waitFor(
              () => h.store.getCase(spec.caseId).posts.some((p) => p.kind === 'reply' && String(p.payload?.preview).includes('LATE_REPLY_ARCHIVED_ONLY')),
              { label: 'late reply archived' },
            );
            finish({ status: 'completed', reportText: 'timeout handled\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          await lateChildGate.hold();
          finish({ status: 'completed', reportText: 'LATE_REPLY_ARCHIVED_ONLY' });
        },
      }),
    ],
  });
  engineRef = h.engine;

  const rTo = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inline-timeout-1',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      peerMode: 'inline',
      maxRuns: 4,
      brief: '超时迟答归档测试',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  caseId = rTo.receipt.caseId;
  await h.assertIdle({ timeoutMs: 8_000 });
  const cTo = h.store.getCase(caseId);
  const m1ToRun = cTo.runs.find((r) => r.memberId === 'm1' && !r.input?.inline);
  assert.ok(m1ToRun);
  assert.equal(m1ToRun.status, 'completed', 'm1 超时处理 Run 必须完成');
  assert.ok(timeoutResp, '必须收到 ask_peer 的超时响应');
  assert.equal(timeoutResp.result.isError, true);
  assert.equal(timeoutResp.result.structuredContent.error.code, 'PEER_TIMEOUT');
  const lateReplyPost = cTo.posts.find((p) => p.kind === 'reply' && String(p.payload?.preview).includes('LATE_REPLY_ARCHIVED_ONLY'));
  assert.ok(lateReplyPost);
  assert.equal(lateReplyPost.payload.text, undefined);
  assert.equal(lateReplyPost.payload.body, undefined);
  const lateArt = h.store.readArtifact({ runId: lateReplyPost.sourceRunId, kind: 'report' });
  assert.ok(lateArt.content.includes('LATE_REPLY_ARCHIVED_ONLY'));
});

test('真实 stdio peer-server.mjs：默认开启 peerMode/inlinePeer 完成往返并注入身份与直连提示', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-sys-peer-def-');
  const defaultWorkers = buildEffectiveWorkerRegistry(null, { source: 'default' });
  const recordedSpecs = [];
  let engineRef = null;
  const httpServer = await startPeerAskHttpServer(t, () => engineRef);

  let defaultInlineResp = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: defaultWorkers,
    peerServerConfig: {
      command: process.execPath,
      args: [PEER_SERVER_SCRIPT],
      port: httpServer.port,
      instanceId: 'inst-test-1',
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            const client = spawnStdioMcpClient(spec.mcpServers[0]);
            try {
              await client.call('initialize', { protocolVersion: '2025-11-25' });
              defaultInlineResp = await client.call('tools/call', {
                name: 'ask_peer',
                arguments: { to: 'm2', question: '默认开启验证' },
              });
            } finally {
              await client.close();
            }
            finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          finish({ status: 'completed', reportText: 'DEFAULT_INLINE_OK' });
        },
      }),
    ],
  });
  engineRef = h.engine;

  const defStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-def-inline',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 2,
      brief: '默认开启轮内直连',
      projectPath: projectDir,
      members: [
        { id: 'm1', alias: '甲席', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'], canHandover: ['m2'] },
        { id: 'm2', alias: '乙席', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle({ timeoutMs: 8_000 });
  const cDef = h.store.getCase(defStart.receipt.caseId);
  const m1DefRun = cDef.runs.find((r) => r.memberId === 'm1' && !r.input?.inline);
  assert.ok(m1DefRun);
  assert.equal(m1DefRun.status, 'completed', 'm1 默认开启直连 Run 必须完成');
  assert.ok(defaultInlineResp, '必须收到默认开启直连的 ask_peer 响应');
  assert.equal(defaultInlineResp.result.isError, false);
  assert.ok(defaultInlineResp.result.structuredContent.reply.includes('DEFAULT_INLINE_OK'));
  const m1Spec = recordedSpecs.find((s) => s.caseId === defStart.receipt.caseId && s.memberId === 'm1' && !s.input?.inline);
  assert.equal(m1Spec.mcpServers?.length, 1);
  assert.ok(m1Spec.rawPrompt.includes('[成员身份] 你是成员 m1（甲席）'));
  assert.ok(m1Spec.rawPrompt.includes('可求助：m2（乙席）'));
  assert.ok(m1Spec.rawPrompt.includes('可交棒：m2（乙席）'));
  assert.ok(m1Spec.rawPrompt.includes('ask_peer({ to, question, refs? })'));
  assert.ok(m1Spec.rawPrompt.includes('"action":"handover"'));
  assert.equal(m1Spec.rawPrompt.includes('"action":"ask_peer"'), false);

  const askReplySpec = recordedSpecs.find((s) => s.caseId === defStart.receipt.caseId && s.memberId === 'm2' && s.input?.inline);
  assert.ok(askReplySpec);
  assert.equal(askReplySpec.rawPrompt.includes('[成员身份]'), false);
  assert.equal(askReplySpec.rawPrompt.includes('[协作直连]'), false);
});
