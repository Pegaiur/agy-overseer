// tests/integration/gate4-r2-regressions.test.ts — Gate 4 R2 盲审 8 组根因定向回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';
import { validateDispatchInput } from '@ovsr/mcp';

const withTempDir = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

const SETTLED_EV: StopEvidence = {
  protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null,
};

function createScriptedCodex(handler: (ctx: DriverStartContextPort) => Promise<DriverRunOutcomePort>) {
  return {
    id: 'codex-gpt' as const,
    label: 'Codex R2',
    transport: 'stdio' as const,
    implemented: true,
    capabilities: { stop: 'external' as const, inlinePeer: false, resumeSession: true, supportsWorktree: true },
    async probe() { return { id: 'codex-gpt', available: true, reason: null, warnings: [] }; },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      const outcome = handler(ctx);
      return { runId: ctx.runId, capabilities: this.capabilities, endTurnReceived: false, async stop() { return null; }, wait: () => outcome };
    },
  };
}

test('R2-1：Codex 初始 member.threadId 经第 2 轮 external_thread_activity、第 3 轮冷启新线程 U 后，第 4 轮稳定续聊 U 绝不倒退重入旧线程 T', async () => {
  const dir = withTempDir('ovsr-g4-r2-4round-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));

  const seen: DriverStartContextPort[] = [];
  let seq = 0;
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedCodex(async (ctx) => {
      seen.push(ctx);
      seq += 1;
      if (seq === 2) {
        await ctx.hooks?.onBeforeSend?.({ binding: { threadId: ctx.threadId ?? 'thr-T', ephemeral: false } });
        return { status: 'blocked', reason: 'external_thread_activity', preStartBlocked: true, stopEvidence: SETTLED_EV };
      }
      const tid = ctx.threadId ?? (seq === 3 ? 'thr-U' : `thr-auto-${seq}`);
      const turnId = `turn-${seq}`;
      const b = { ...(ctx.sessionMeta ?? {}), threadId: tid, turnId, ephemeral: false };
      await ctx.hooks?.onStarted?.({ binding: b });
      return {
        status: 'completed',
        reportText: `round-${seq}\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
        endTurnReceived: true,
        stopEvidence: SETTLED_EV,
        bindingPatch: b,
      };
    }),
  );

  const engine = new CaseEngine({ instanceId: 'sc-r2-1', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // Round 1: 使用初始 member.threadId='thr-T' 成功完成
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-4r-1', template: 'consult', brief: '4-round continuity',
        projectPath: repoDir, independentReview: false, maxRuns: 8,
        members: [{ id: 'c1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr-T' }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seen[0]!.threadId, 'thr-T');

    // Round 2: 在 thr-T 上触发 external_thread_activity 阻断
    await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-4r-2', caseId: started.caseId, expectedRevision: store.queryCaseStatus(started.caseId)!.revision, next: 'continue', targetMembers: ['c1'], message: 'r2' },
    });
    await waitUntil(() => seen.length >= 2 && store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seen[1]!.threadId, 'thr-T');
    assert.equal(seen[1]!.expectedLastTurnId, 'turn-1');

    // Round 3: prior_blocked 冷启新线程 thr-U（不带旧线程 T）
    await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-4r-3', caseId: started.caseId, expectedRevision: store.queryCaseStatus(started.caseId)!.revision, message: 'r3' },
    });
    await waitUntil(() => seen.length >= 3 && store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seen[2]!.threadId, undefined, '第 3 轮冷启不得携旧线程 T');
    assert.equal(seen[2]!.sessionMeta?.['sessionResetReason'], 'prior_blocked');
    const round3RunId = seen[2]!.runId;

    // Round 4: 必须续聊第 3 轮的新线程 thr-U（含 expectedLastTurnId='turn-3'），绝不把名册初始 T 当作 explicit_thread_override 倒退重入
    await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-4r-4', caseId: started.caseId, expectedRevision: store.queryCaseStatus(started.caseId)!.revision, next: 'continue', targetMembers: ['c1'], message: 'r4' },
    });
    await waitUntil(() => seen.length >= 4 && store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(seen[3]!.threadId, 'thr-U', '第 4 轮必须续聊新线程 U，严禁倒退重入已污染旧线程 T');
    assert.equal(seen[3]!.expectedLastTurnId, 'turn-3');
    assert.equal(seen[3]!.sessionMeta?.['resumedFromRunId'], round3RunId);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2-2 & R2-4：case.resume（多成员与单发）保留冻结 snapshotVersion:1 与 Hermes workerId/memoryScope/hermesHome，且 Hermes 单发/续轮按真实 caseId/runId 派生键', async () => {
  const dir = withTempDir('ovsr-g4-r2-snap-');
  const repoDir = path.join(dir, 'repo');
  const customHermesHome = path.join(dir, 'my-hermes-home');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(customHermesHome, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 5,
      slots: {
        worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high' },
        'heavy-worker': { adapter: 'hermes-acp', memoryScope: 'case' },
      },
    }),
    'utf8',
  );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const hermesSeen: DriverStartContextPort[] = [];
  let failFirstHermesSingle = true;
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createFakeDriver({
        id: 'agy-acp',
        capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
        defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true } },
      }),
    )
    .registerAdapter(
      createFakeDriver({
        id: 'hermes-acp',
        capabilities: { stop: 'protocol', inlinePeer: true, resumeSession: true, supportsWorktree: true, memoryIsolation: 'session_rules', defaultMemoryScope: 'case' },
        defaultScript: { autoSettle: false },
        onStart: (ctrl, ctx) => {
          hermesSeen.push(ctx);
          if (failFirstHermesSingle && ctx.brief === 'single hermes frozen') {
            failFirstHermesSingle = false;
            ctrl.settle({ status: 'blocked', reason: 'transient_err', summary: 'blocked once', endTurnReceived: false });
          } else {
            ctrl.settle({ status: 'completed', reportText: 'hermes ok\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true });
          }
        },
      }),
    );

  const workersLoader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-r2-2', store, drivers: registry, signals, runsDir: path.join(dir, 'runs'), worktreesDir: path.join(dir, 'wt') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    // 1. 多成员 consult 经 case.resume 产生的第 2 轮 Run 必须携带冻结 snapshotVersion:1
    const mc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-mc-snap-1', template: 'consult', brief: 'mc resume snapshot',
        projectPath: repoDir, independentReview: false, maxRuns: 6,
        members: [{ id: 'a1', role: 'advisor', workerId: 'worker' }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(mc.caseId)?.state === 'waiting');
    const mcRes = (await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-mc-snap-2', caseId: mc.caseId, expectedRevision: store.queryCaseStatus(mc.caseId)!.revision, next: 'continue', targetMembers: ['a1'], message: 'r2' },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(mc.caseId)?.state === 'waiting');
    const mcR2 = store.queryRunDetail(mcRes.runIds[0]!, 'internal_gather')!;
    assert.equal(mcR2.execution['snapshotVersion'], 1, 'case.resume 后继 Run 必须保留冻结 snapshotVersion:1');
    assert.equal(mcR2.execution['registryRevision'], 5);

    // 2. 单发 Hermes（槽位 heavy-worker + memoryScope:'case' + 显式 hermesHome）：首轮 memoryKey 用真实 caseId，阻断后恢复保留全部冻结配置
    const sg = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-r2-sg-hermes-1',
        workerId: 'heavy-worker',
        brief: 'single hermes frozen',
        projectPath: repoDir,
        hermesHome: customHermesHome,
        maxRuns: 4,
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(sg.caseId)?.state === 'waiting');
    const sgR1 = store.queryRunDetail(sg.runId, 'internal_gather')!;
    assert.ok(
      sgR1.memoryKey?.startsWith('hermes:case:'),
      `single Hermes 默认 case 域必须用真实 caseId 生成 hermes:case:...，实得 ${String(sgR1.memoryKey)}`,
    );
    assert.equal(sgR1.execution['snapshotVersion'], 1);

    const sgRes = (await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-sg-hermes-2', caseId: sg.caseId, expectedRevision: store.queryCaseStatus(sg.caseId)!.revision, message: 'retry single' },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(sg.caseId)?.state === 'closed');
    const sgR2 = store.queryRunDetail(sgRes.runIds[0]!, 'internal_gather')!;
    assert.equal(sgR2.execution['snapshotVersion'], 1, '单发恢复必须保留冻结 snapshotVersion:1');
    assert.equal(sgR2.execution['registryRevision'], 5);
    assert.equal(sgR2.execution['workerId'], 'heavy-worker');
    const sgR2Ctx = hermesSeen.find((c) => c.runId === sgRes.runIds[0])!;
    assert.equal(sgR2Ctx.workerId, 'heavy-worker', '单发恢复必须保留原 workerId');
    assert.equal(sgR2Ctx.memoryScope, 'case', '单发恢复必须保留原 memoryScope');
    assert.equal(sgR2Ctx.hermesHome, customHermesHome, '单发恢复必须保留显式 hermesHome');

    // 3. Hermes run 域在普通 consult 的第 1 轮与第 2 轮各自按真实 runId 重算（绝不把首轮派生 hermes:run:<id> 当显式键复用）
    const hRunScope = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-hrun-1', template: 'consult', brief: 'hermes run scope distinct',
        projectPath: repoDir, independentReview: false, maxRuns: 6,
        members: [{ id: 'h1', role: 'advisor', workerId: 'hermes-acp', adapter: 'hermes-acp', memoryScope: 'run' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(hRunScope.caseId)?.state === 'waiting');
    const hRun1Detail = store.queryRunDetail(hRunScope.runIds[0]!, 'internal_gather')!;
    const hRunRes = (await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-r2-hrun-2', caseId: hRunScope.caseId, expectedRevision: store.queryCaseStatus(hRunScope.caseId)!.revision, next: 'continue', targetMembers: ['h1'], message: 'r2' },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(hRunScope.caseId)?.state === 'waiting');
    const hRun2Detail = store.queryRunDetail(hRunRes.runIds[0]!, 'internal_gather')!;
    assert.ok(hRun1Detail.memoryKey?.startsWith('hermes:run:'));
    assert.ok(hRun2Detail.memoryKey?.startsWith('hermes:run:'));
    assert.notEqual(hRun1Detail.memoryKey, hRun2Detail.memoryKey, '不同 Run 的 hermes:run 派生键必须按各自真实 runId 重算');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2-3, R2-5, R2-6, R2-7 & R2-8：同号重放双向校验、盲审清空 sessionKey、config.independentReview、非 Codex 单发拒 ephemeral、inlinePeer 交集与 MCP 单发白名单', async () => {
  const dir = withTempDir('ovsr-g4-r2-rules-');
  const repoDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      slots: {
        worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', inlinePeer: false },
        'gpt-expert': { adapter: 'codex-gpt' },
      },
    }),
    'utf8',
  );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const agySeen: DriverStartContextPort[] = [];
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createFakeDriver({
        id: 'agy-acp',
        capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
        defaultScript: { autoSettle: false },
        onStart: (ctrl, ctx) => {
          agySeen.push(ctx);
          ctrl.settle({ status: 'completed', reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true });
        },
      }),
    )
    .registerAdapter(
      createFakeDriver({
        id: 'codex-gpt',
        capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsWorktree: true },
        defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'ok', endTurnReceived: true } },
      }),
    );

  const workersLoader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-r2-3', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    // 1. 多成员同号重放：篡改 member.id 或显式 adapter 必报 REQUEST_CONFLICT
    const mStart = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-m-replay', template: 'consult', brief: 'strict replay',
        projectPath: repoDir, independentReview: false,
        members: [{ id: 'alice', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(mStart.caseId)?.state === 'waiting');

    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'start', requestId: 'req-r2-m-replay', template: 'consult', brief: 'strict replay',
          projectPath: repoDir, independentReview: false,
          members: [{ id: 'bob', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'start', requestId: 'req-r2-m-replay', template: 'consult', brief: 'strict replay',
          projectPath: repoDir, independentReview: false,
          members: [{ id: 'alice', role: 'advisor', workerId: 'agy-acp', adapter: 'codex-gpt' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // 2. 单发同时传 workerId:'gpt-expert' 与 adapter:'agy-acp'：原样重放必幂等，改 adapter 必报 REQUEST_CONFLICT
    const sStart = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-r2-s-replay', workerId: 'gpt-expert', adapter: 'agy-acp', brief: 'slot overrides adapter', projectPath: repoDir },
    })) as { caseId: string; replayed: boolean };
    assert.equal(sStart.replayed, false);
    const sReplay = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-r2-s-replay', workerId: 'gpt-expert', adapter: 'agy-acp', brief: 'slot overrides adapter', projectPath: repoDir },
    })) as { caseId: string; replayed: boolean };
    assert.equal(sReplay.replayed, true);
    assert.equal(sReplay.caseId, sStart.caseId);
    await assert.rejects(
      () => service.handleCall({
        op: 'dispatch',
        input: { requestId: 'req-r2-s-replay', workerId: 'gpt-expert', adapter: 'hermes-acp', brief: 'slot overrides adapter', projectPath: repoDir },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    await waitUntil(() => store.queryCaseStatus(sStart.caseId)?.state === 'closed');

    // 3. 强制盲审 consult：双 Codex 带同一显式 sessionKey 预留期清空键不误报 BUSY；config.independentReview:true 不固化 codexDefaultEphemeral
    const blindC = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-blind-sk', template: 'consult', brief: 'blind clears sessionKey',
        projectPath: repoDir, config: { independentReview: true },
        members: [
          { id: 'b1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', sessionKey: 'custom:shared-sk' },
          { id: 'b2', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', sessionKey: 'custom:shared-sk' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(blindC.caseId)?.state === 'waiting');
    const blindDetail = store.queryCaseDetail(blindC.caseId, { viewer: 'internal_gather' })!;
    assert.equal(blindDetail.config['codexDefaultEphemeral'], undefined, 'config.independentReview:true 不得固化 codexDefaultEphemeral');
    for (const rid of blindC.runIds) {
      assert.equal(store.queryRunDetail(rid, 'internal_gather')!.sessionKey, null, '强制盲审预留期应清空 sessionKey');
    }

    // 4. 非 Codex single 成员显式 ephemeral:false 必拒收 INVALID_INPUT/driver_param_unsupported
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'start', requestId: 'req-r2-noncodex-single-eph', template: 'single', brief: 'bad eph',
          projectPath: repoDir,
          members: [{ id: 'm1', role: 'worker', workerId: 'agy-acp', adapter: 'agy-acp', ephemeral: false }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'driver_param_unsupported',
    );

    // 5. 预设 inlinePeer:false 不可被成员 inlinePeer:true 绕过
    const peerCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start', requestId: 'req-r2-inline-cap', template: 'salon', brief: 'preset inlinePeer false wins',
        projectPath: repoDir, startMode: 'sequential', peerMode: 'inline',
        members: [
          { id: 'p1', role: 'peer', workerId: 'worker', inlinePeer: true, canAsk: ['p2'] },
          { id: 'p2', role: 'peer', workerId: 'worker' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(peerCase.caseId)?.state === 'waiting');
    const p1Ctx = agySeen.find((c) => c.caseId === peerCase.caseId && c.memberId === 'p1')!;
    assert.equal(p1Ctx.mcpServers, undefined, '预设关闭 inlinePeer 时严禁被成员 inlinePeer:true 绕过注入 ovsr-peer');
    assert.equal(store.queryRunDetail(peerCase.runIds[0]!, 'internal_gather')!.execution['inlinePeer'], false);

    // 6. MCP validateDispatchInput 贯通 profile / threadId / memoryScope / hermesHome 并继续拦截未知键
    const validated = validateDispatchInput({
      brief: 'mcp dispatch extras',
      requestId: 'req-mcp-val-1',
      profile: 'gpt-expert',
      threadId: 'thr-manual-1',
      memoryScope: 'project',
      hermesHome: '/tmp/h',
      projectPath: repoDir,
    });
    assert.equal(validated['profile'], 'gpt-expert');
    assert.equal(validated['threadId'], 'thr-manual-1');
    assert.throws(() => validateDispatchInput({ brief: 'bad', requestId: 'req-mcp-val-2', unknownField: 1 }));
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
