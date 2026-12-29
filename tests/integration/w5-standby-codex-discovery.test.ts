// tests/integration/w5-standby-codex-discovery.test.ts — W5 Codex 待命复用、只读 reuse、MCP 追踪、standbySeats 有界发现与 reload 排空测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  DriverRunHandlePort,
  DriverStartContextPort,
  StopEvidence,
} from '@ovsr/protocol';
import { createRuntimeLayout, createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { MAX_STANDBY_SEATS, openStore } from '@ovsr/store';
import { DatabaseSync } from 'node:sqlite';
import {
  CaseEngine,
  STANDBY_CHECKOUT_VERIFY_HINT,
  SidecarService,
  startSidecar,
} from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ statusCode: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function callMcpTool(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError?: boolean;
  structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
}> {
  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(resp?.result, `工具 ${name} 期望返回 result`);
  return resp.result as {
    isError?: boolean;
    structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
  };
}

function createScriptedCodexAndAgyRegistry() {
  const codexContexts: DriverStartContextPort[] = [];
  const codexQueue: Array<(ctx: DriverStartContextPort) => {
    readonly threadId?: string;
    readonly turnId?: string;
    readonly status: 'completed' | 'failed';
    readonly reportText?: string;
  }> = [];

  const settledEvidence: StopEvidence = {
    protocolStop: true,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  };

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: {
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
      },
      onStart: async (ctrl, ctx) => {
        const binding = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: ctx.resumeSessionId ?? `acp-${ctx.runId}`,
          geminiDir: ctx.sessionDir ?? '',
          ...(ctx.pendingDeliveryMeta ?? {}),
        };
        await ctrl.triggerBeforeSend({ binding });
        await ctrl.triggerStarted({ binding });
        ctrl.settle({
          status: 'completed',
          reportText: 'AGY_SEAT_OK',
          endTurnReceived: true,
          bindingPatch: binding,
        });
      },
    }),
  );

  const codexAdapter = {
    id: 'codex-gpt',
    label: 'Codex Scripted',
    transport: 'stdio' as const,
    implemented: true,
    capabilities: {
      adapter: 'codex-gpt',
      role: 'gpt' as const,
      stop: 'external' as const,
      inlinePeer: false,
      resumeSession: true,
      supportsImages: false,
      supportsWorktree: true,
      memoryIsolation: 'none' as const,
      defaultMemoryScope: null,
    },
    async probe() {
      return { id: 'codex-gpt', available: true, reason: null, warnings: [], capabilities: this.capabilities };
    },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      codexContexts.push(ctx);
      const nextFn = codexQueue.shift();
      const res = nextFn
        ? nextFn(ctx)
        : { status: 'completed' as const, reportText: 'CODEX_DEFAULT_OK' };
      const tid = res.threadId ?? ctx.threadId ?? `thr-${ctx.runId}`;
      const turnId = res.turnId ?? `turn-${ctx.runId}`;
      const binding = {
        ...(ctx.sessionMeta ?? {}),
        threadId: tid,
        turnId,
        ephemeral: ctx.ephemeral === true,
        ...(ctx.pendingDeliveryMeta ?? {}),
      };
      const outcomePromise = (async () => {
        await ctx.hooks?.onBound?.({ threadId: tid, ephemeral: ctx.ephemeral === true });
        await ctx.hooks?.onBeforeSend?.({ binding });
        await ctx.hooks?.onStarted?.({ binding });
        return {
          status: res.status,
          reportText: res.reportText,
          endTurnReceived: res.status === 'completed',
          stopEvidence: settledEvidence,
          bindingPatch: binding,
        };
      })();
      return {
        runId: ctx.runId,
        capabilities: codexAdapter.capabilities,
        endTurnReceived: true,
        async stop() {
          return settledEvidence;
        },
        wait() {
          return outcomePromise;
        },
      };
    },
  };
  registry.registerAdapter(codexAdapter);

  return { registry, codexContexts, codexQueue };
}

test('W5-E3：Codex 连续 3 次 resume+delta（持久默认 ephemeral:false）与只读 workspace.reuse 留席 + MCP submit_wait/wait 追踪', async () => {
  const dir = makeTempDir('ovsr-w5-e3-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const { registry, codexContexts, codexQueue } = createScriptedCodexAndAgyRegistry();
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });

    codexQueue.push(() => ({ threadId: 'thr-sb-c1', turnId: 'turn-c1', status: 'completed', reportText: 'CODEX_ANS_1' }));
    const sw1 = await callMcpTool(mcp, 1, 'overseer_submit_wait', {
      requestId: 'req-e3-sw1',
      adapter: 'codex-gpt',
      purpose: 'research',
      retention: 'standby',
      brief: 'CODEX_BRIEF_INITIAL_TOKEN',
      projectPath: repoDir,
      timeoutSec: 5,
    });
    assert.equal(sw1.structuredContent.ok, true);
    const sw1Data = sw1.structuredContent.data as {
      timedOut: boolean;
      receipt: { runId: string; caseId: string; replayed?: boolean };
      items: Array<{
        kind: string;
        state: string;
        revision?: number;
        exit?: { class: string; reason: string; suggestedActions?: string[] };
        selectedReports?: Array<{ kind: string; runId: string; postId: number }>;
      }>;
    };
    assert.equal(sw1Data.timedOut, false);
    assert.ok(sw1Data.receipt.runId);
    assert.equal(sw1Data.receipt.replayed, false);
    assert.equal(sw1Data.items[0]?.kind, 'case');
    assert.equal(sw1Data.items[0]?.state, 'standby');
    assert.equal(sw1Data.items[0]?.exit?.reason, 'standby_ready');
    assert.deepEqual(sw1Data.items[0]?.exit?.suggestedActions, ['resume', 'close']);
    assert.equal(sw1Data.items[0]?.selectedReports?.[0]?.kind, 'delivery');
    assert.equal(sw1Data.items[0]?.selectedReports?.[0]?.runId, sw1Data.receipt.runId);
    assert.equal(codexContexts[0]?.ephemeral, false, 'Codex standby 首轮必须默认持久线程 ephemeral=false');

    // 同号重放 submit_wait 仍追踪 Case 段并保留 receipt.runId
    const sw1Replay = await callMcpTool(mcp, 2, 'overseer_submit_wait', {
      requestId: 'req-e3-sw1',
      adapter: 'codex-gpt',
      purpose: 'research',
      retention: 'standby',
      brief: 'CODEX_BRIEF_INITIAL_TOKEN',
      projectPath: repoDir,
      timeoutSec: 5,
    });
    const sw1ReplayData = sw1Replay.structuredContent.data as typeof sw1Data;
    assert.equal(sw1ReplayData.receipt.replayed, true);
    assert.equal(sw1ReplayData.receipt.runId, sw1Data.receipt.runId);
    assert.equal(sw1ReplayData.items[0]?.kind, 'case');
    assert.equal(sw1ReplayData.items[0]?.state, 'standby');

    // overseer_wait(requestIds) 经 aliases 追踪 Case 段（无 receipt），显式 targets:[{kind:'run'}] 保持 Run 终态投影
    const waitReq = await callMcpTool(mcp, 3, 'overseer_wait', {
      requestIds: ['req-e3-sw1'],
      timeoutSec: 5,
    });
    const waitReqData = waitReq.structuredContent.data as {
      receipt?: unknown;
      aliases: Array<{ requestId: string; ref: string; kind: string }>;
      items: Array<{ kind: string; state: string; exit?: { reason: string } }>;
    };
    assert.equal(waitReqData.receipt, undefined);
    assert.equal(waitReqData.aliases[0]?.kind, 'case');
    assert.equal(waitReqData.items[0]?.kind, 'case');
    assert.equal(waitReqData.items[0]?.state, 'standby');

    const waitRun = await callMcpTool(mcp, 4, 'overseer_wait', {
      targets: [{ kind: 'run', runId: sw1Data.receipt.runId }],
      timeoutSec: 5,
    });
    const waitRunData = waitRun.structuredContent.data as {
      items: Array<{ kind: string; state: string }>;
    };
    assert.equal(waitRunData.items[0]?.kind, 'run');
    assert.equal(waitRunData.items[0]?.state, 'settled');

    // Turn 2 & Turn 3: 连续 2 次追问命中 threadId + expectedLastTurnId + delta（旧题零重复）
    codexQueue.push(() => ({ threadId: 'thr-sb-c1', turnId: 'turn-c2', status: 'completed', reportText: 'CODEX_ANS_2' }));
    const sw2 = await callMcpTool(mcp, 5, 'overseer_submit_wait', {
      action: 'resume',
      requestId: 'req-e3-sw2',
      caseId: sw1Data.receipt.caseId,
      expectedRevision: sw1Data.items[0]!.revision!,
      message: 'CODEX_Q2_UNIQUE',
      timeoutSec: 5,
    });
    const sw2Data = sw2.structuredContent.data as typeof sw1Data;
    assert.equal(sw2Data.items[0]?.state, 'standby');
    assert.equal(codexContexts[1]?.threadId, 'thr-sb-c1');
    assert.equal(codexContexts[1]?.expectedLastTurnId, 'turn-c1');
    assert.equal(codexContexts[1]?.ephemeral, false);
    const cp2 = codexContexts[1]?.rawPrompt ?? '';
    assert.match(cp2, /CODEX_Q2_UNIQUE/);
    assert.ok(cp2.includes(STANDBY_CHECKOUT_VERIFY_HINT));
    assert.doesNotMatch(cp2, /CODEX_BRIEF_INITIAL_TOKEN/);

    codexQueue.push(() => ({ threadId: 'thr-sb-c1', turnId: 'turn-c3', status: 'completed', reportText: 'CODEX_ANS_3' }));
    const sw3 = await callMcpTool(mcp, 6, 'overseer_submit_wait', {
      action: 'resume',
      requestId: 'req-e3-sw3',
      caseId: sw1Data.receipt.caseId,
      expectedRevision: sw2Data.items[0]!.revision!,
      message: 'CODEX_Q3_UNIQUE',
      timeoutSec: 5,
    });
    const sw3Data = sw3.structuredContent.data as typeof sw1Data;
    assert.equal(sw3Data.items[0]?.state, 'standby');
    assert.equal(codexContexts[2]?.threadId, 'thr-sb-c1');
    assert.equal(codexContexts[2]?.expectedLastTurnId, 'turn-c2');
    const cp3 = codexContexts[2]?.rawPrompt ?? '';
    assert.match(cp3, /CODEX_Q3_UNIQUE/);
    assert.doesNotMatch(cp3, /CODEX_Q2_UNIQUE/);

    // 只读 workspace: { mode: 'reuse', workspaceId } 允许启用 retention: 'standby' 且不占写锁
    const rdRes = await callMcpTool(mcp, 7, 'overseer_query', { view: 'detail', runId: sw1Data.receipt.runId });
    const reuseWorkspaceId = (rdRes.structuredContent.data as { workspace?: { id?: string; workspaceId?: string } }).workspace?.id
      ?? (rdRes.structuredContent.data as { workspace?: { workspaceId?: string } }).workspace?.workspaceId;
    assert.ok(reuseWorkspaceId, '应从 run_detail 获取可复用的只读 workspaceId');
    codexQueue.push(() => ({ threadId: 'thr-sb-reuse', turnId: 'turn-r1', status: 'completed', reportText: 'REUSE_RO_OK' }));
    const reuseSw = await callMcpTool(mcp, 8, 'overseer_submit_wait', {
      requestId: 'req-e3-reuse',
      adapter: 'codex-gpt',
      purpose: 'research',
      retention: 'standby',
      workspace: { mode: 'reuse', workspaceId: reuseWorkspaceId },
      brief: 'readonly reuse standby',
      projectPath: repoDir,
      timeoutSec: 5,
    });
    assert.equal(reuseSw.structuredContent.ok, true);
    const reuseData = reuseSw.structuredContent.data as typeof sw1Data;
    assert.equal(reuseData.items[0]?.state, 'standby');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W5-E4：standbySeats 有界发现（<=8 席、项目筛选、防 pause 冒充/排除活跃与 unknown、常数 SQL 零 N+1）', async () => {
  const dir = makeTempDir('ovsr-w5-e4-');
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  const worktreesDir = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'sig');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const { registry } = createScriptedCodexAndAgyRegistry();
  const engine = new CaseEngine({ instanceId: 'sc-w5-e4', store, drivers: registry, signals, runsDir, worktreesDir });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const createdIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const targetRepo = i < 7 ? repoA : repoB;
      const res = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `req-seat-${i}`,
          adapter: i % 2 === 0 ? 'agy-acp' : 'codex-gpt',
          purpose: 'research',
          retention: 'standby',
          brief: `seat query ${i}`,
          projectPath: targetRepo,
          conversationId: `conv-${i}`,
        },
      })) as { caseId: string };
      createdIds.push(res.caseId);
    }
    await waitUntil(() =>
      createdIds.every((id) => {
        const st = store.queryCaseStatus(id);
        return st?.state === 'waiting' && st.activeRunCount === 0 && st.exit?.reason === 'standby_ready';
      }),
    );

    // 伪造 1 个手动 pause(reason:'standby_ready')（exit.class=interrupted）+ 1 个含未解 unknown Run 的待命席 -> 严禁计入 standbySeats
    const spoofed = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-spoof-pause',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        brief: 'will be manually paused',
        projectPath: repoB,
      },
    })) as { caseId: string };
    const withUnknown = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-with-unknown',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        brief: 'has unresolved unknown run',
        projectPath: repoB,
      },
    })) as { caseId: string; runId: string };
    await waitUntil(
      () =>
        store.queryCaseStatus(spoofed.caseId)?.state === 'waiting' &&
        store.queryCaseStatus(withUnknown.caseId)?.state === 'waiting',
    );
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, from_member, request_id, payload_json, receipt_json, created_at)
           VALUES (?, 1, 'control', 'user', 'req-spoof-pause-ctrl', ?, '{}', ?)`,
        )
        .run(
          spoofed.caseId,
          JSON.stringify({
            action: 'pause',
            reason: 'standby_ready',
            exit: { class: 'interrupted', reason: 'standby_ready', anchor: { stage: 'single' } },
          }),
          '2099-01-01T00:00:00.000Z',
        );
      // 给 withUnknown 挂上一条未释放的 unknown Run，即使 Case 状态与退出帖为 standby_ready 也必须排除
      rawDb
        .prepare(`UPDATE runs SET status = 'unknown', released_at = NULL WHERE id = ?`)
        .run(withUnknown.runId);
    } finally {
      rawDb.close();
    }

    // 常数 SQL 零 N+1 校验（监听 DatabaseSync.prototype.prepare 调用次数）
    let prepareCalls = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
      prepareCalls += 1;
      return origPrepare.call(this, sql);
    };
    let allView: ReturnType<typeof store.queryProjectsView>;
    let repoBView: ReturnType<typeof store.queryProjectsView>;
    let callsForAll = 0;
    try {
      allView = store.queryProjectsView({ includeActivity: true });
      callsForAll = prepareCalls;
      prepareCalls = 0;
      repoBView = store.queryProjectsView({ projectPath: repoB, includeActivity: true });
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }

    assert.equal(allView.standbySeats?.length, MAX_STANDBY_SEATS, '全局 standbySeats 必须有界截断为 8 席');
    assert.ok(callsForAll <= 12, `queryProjectsView(includeActivity:true) 必须常数 SQL 零 N+1，实测 ${callsForAll} 次`);

    assert.equal(repoBView.standbySeats?.length, 3);
    assert.equal(
      repoBView.standbySeats?.some((s) => s.caseId === spoofed.caseId),
      false,
      '手动 pause(reason:"standby_ready") 严禁混入 standbySeats',
    );
    assert.equal(
      repoBView.standbySeats?.some((s) => s.caseId === withUnknown.caseId),
      false,
      '含未释放 unknown Run 的待命席严禁混入 standbySeats',
    );
    const sample = repoBView.standbySeats![0]!;
    assert.ok(sample.caseId);
    assert.ok(sample.revision >= 1);
    assert.ok(sample.projectId);
    assert.ok(sample.checkoutRoot);
    assert.ok(sample.adapter === 'agy-acp' || sample.adapter === 'codex-gpt');
    assert.equal(sample.remainingRuns, 15);
    assert.ok(sample.conversationId?.startsWith('conv-'));
    assert.ok(sample.updatedAt);

    // 同样校验 projectId 筛选
    const byIdView = store.queryProjectsView({ projectId: sample.projectId, includeActivity: true });
    assert.equal(byIdView.standbySeats?.length, 3);

    const compactView = store.queryProjectsView({ includeActivity: false });
    assert.equal(compactView.standbySeats, undefined);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W5-E5：待命席处于 waiting / standby_ready 时不阻塞 Sidecar reload 原子排空', async () => {
  const dir = makeTempDir('ovsr-w5-e5-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const { registry } = createScriptedCodexAndAgyRegistry();
  let shutdownCount = 0;
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
    onShutdown: () => {
      shutdownCount += 1;
    },
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });
    const sw = await callMcpTool(mcp, 1, 'overseer_submit_wait', {
      requestId: 'req-e5-sb',
      adapter: 'agy-acp',
      purpose: 'research',
      retention: 'standby',
      brief: 'standby seat during reload',
      projectPath: repoDir,
      timeoutSec: 5,
    });
    assert.equal(sw.structuredContent.ok, true);
    const swData = sw.structuredContent.data as { items: Array<{ state: string }> };
    assert.equal(swData.items[0]?.state, 'standby');

    const reloadRes = await rawHttpRequest({
      port: sidecar.runtime.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: {
        host: `127.0.0.1:${sidecar.runtime.port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ifInstanceId: sidecar.runtime.instanceId }),
    });
    assert.equal(reloadRes.statusCode, 202, '待命席绝不可阻塞 Sidecar reload 排空');

    await waitUntil(() => shutdownCount === 1, 3_000);
    assert.equal(shutdownCount, 1);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W5-E6：单席 members 路径携带顶层 purpose=implement 与 retention=standby 在两公开入口及 Sidecar 同步拒收且零建案', async () => {
  const dir = makeTempDir('ovsr-w5-e6-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const { registry } = createScriptedCodexAndAgyRegistry();
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });
    const badStartPayload = {
      action: 'start',
      requestId: 'w5-write-case',
      template: 'single',
      brief: '修改代码',
      retention: 'standby',
      purpose: 'implement',
      projectPath: repoDir,
      members: [{ profile: 'agy-acp', access: 'read' }],
    };

    // 1. overseer_case(start) 同步拒收（-32602 / INVALID_INPUT）
    const caseResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'overseer_case', arguments: badStartPayload },
    });
    assert.ok(caseResp && 'error' in caseResp && caseResp.error, 'overseer_case(start) 应同步拒收顶层 purpose=implement + standby');
    assert.equal(caseResp.error.code, -32602);

    // 2. overseer_submit_wait(action: "start") 同步拒收（-32602 / INVALID_INPUT）
    const swResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: { ...badStartPayload, requestId: 'w5-write-sw', timeoutSec: 5 },
      },
    });
    assert.ok(swResp && 'error' in swResp && swResp.error, 'overseer_submit_wait(start) 应同步拒收顶层 purpose=implement + standby');
    assert.equal(swResp.error.code, -32602);

    // 3. 直连 Sidecar HTTP /v1/call 同样同步拒收，防止绕过 MCP 静态校验
    const directRes = await rawHttpRequest({
      port: sidecar.runtime.port,
      method: 'POST',
      path: '/v1/call',
      headers: {
        host: `127.0.0.1:${sidecar.runtime.port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        op: 'case',
        input: { ...badStartPayload, requestId: 'w5-write-sidecar' },
      }),
    });
    const directJson = JSON.parse(directRes.bodyText) as { ok: boolean; error?: { code?: string; reason?: string } };
    assert.equal(directJson.ok, false);
    assert.equal(directJson.error?.code, 'INVALID_INPUT');
    assert.equal(directJson.error?.reason, 'standby_requires_read_access');

    // 4. 验证零建案、零请求落库
    const listRes = await callMcpTool(mcp, 103, 'overseer_query', {
      view: 'case_list',
    });
    assert.equal(listRes.structuredContent.ok, true);
    const listed = listRes.structuredContent.data as { cases: unknown[] };
    assert.equal(listed.cases.length, 0, '越权 standby 写任务拒收后严禁残留任何 Case');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
