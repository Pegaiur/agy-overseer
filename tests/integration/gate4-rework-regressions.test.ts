// tests/integration/gate4-rework-regressions.test.ts — Gate 4 R1 盲审 9 项阻塞与顺带问题定向回归测试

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
import { IpcClient, createRuntimeLayout, createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader, startSidecar } from '@ovsr/sidecar';
import { createNonWorkerEnv } from '../support/test-env.ts';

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

function createScriptedCodexAdapter(handler: (ctx: DriverStartContextPort) => Promise<DriverRunOutcomePort>) {
  return {
    id: 'codex-gpt' as const,
    label: 'Codex Scripted',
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

test('R1-1：Codex 经 onBeforeSend 进入 bound（未启动）后 preStartBlocked 退预算、剥离 delivered*、禁写 single delivery，且 unknown 永不退款', async () => {
  const dir = withTempDir('ovsr-g4-r1-bound-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));

  let mode: 'bound_prestart_single' | 'bound_prestart_multi' | 'unknown_prestart' = 'bound_prestart_single';
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createScriptedCodexAdapter(async (ctx) => {
      const tid = `thr-${mode}`;
      await ctx.hooks?.onBeforeSend?.({ binding: { threadId: tid, ephemeral: false } });
      if (mode === 'unknown_prestart') {
        return {
          status: 'unknown', reason: 'pre_send_check_failed', preStartBlocked: true,
          bindingPatch: { threadId: tid, deliveredSourceRunId: 'leak-src' }, stopEvidence: SETTLED_EV,
        };
      }
      return {
        status: 'blocked', reason: 'external_thread_activity', preStartBlocked: true,
        bindingPatch: { threadId: tid, deliveredReplyPostIds: [999], deliveredSourceRunId: 'leak-src' },
        stopEvidence: SETTLED_EV,
      };
    }),
  );

  const engine = new CaseEngine({ instanceId: 'sc-r1-1', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    mode = 'bound_prestart_single';
    const sg = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-r1-bound-sg', adapter: 'codex-gpt', brief: 'single bound prestart', projectPath: repoDir, ephemeral: false },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(sg.caseId)?.state !== 'running');
    const sgDetail = store.queryCaseDetail(sg.caseId, { viewer: 'internal_gather' })!;
    const sgRun = store.queryRunDetail(sg.runId, 'internal_gather')!;
    assert.equal(sgRun.sendState, 'bound');
    assert.equal(sgDetail.remainingRuns, 0, 'V6 Worker 免预算池守 0 哨兵');
    assert.equal(sgDetail.posts.filter((p) => p.kind === 'delivery').length, 0, 'single preStartBlocked 严禁写 delivery 帖');
    assert.equal(sgRun.binding['deliveredSourceRunId'], undefined, 'bound 后 preStartBlocked 必须剥离 delivered*');

    mode = 'bound_prestart_multi';
    const mc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-bound-mc', brief: 'multi bound prestart',
        projectPath: repoDir, blind: false, ephemeral: false, maxRuns: 5,
        members: [{ id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(mc.caseId)?.state === 'waiting');
    const mcStatus = store.queryCaseStatus(mc.caseId)!;
    const mcRun = store.queryRunDetail(mc.runIds[0]!, 'internal_gather')!;
    assert.equal(mcRun.sendState, 'bound');
    assert.equal(mcStatus.remainingRuns, 5, '多成员 bound 后 preStartBlocked 必须退还预算');
    assert.equal(mcRun.binding['deliveredReplyPostIds'], undefined);

    mode = 'unknown_prestart';
    const uk = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-bound-uk', brief: 'unknown no refund',
        projectPath: repoDir, blind: false, ephemeral: false, maxRuns: 3,
        members: [{ id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(uk.caseId)?.state === 'waiting');
    const ukStatus = store.queryCaseStatus(uk.caseId)!;
    assert.equal(ukStatus.remainingRuns, 2, 'unknown 永不退款');
    assert.deepEqual(ukStatus.unresolvedRunIds, [uk.runIds[0]]);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R1-2：多成员 workers.json 同号重放幂等、显式 adapter 不绕过禁用槽/缺预设、后继 Run 保留冻结快照、ENOENT 清空回退与生产零 fake 后门', async () => {
  const dir = withTempDir('ovsr-g4-r1-workers-');
  const repoDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2, revision: 3,
      slots: {
        worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high' },
        'heavy-worker': { adapter: 'agy-acp', model: 'gemini-helium', effort: 'xhigh', enabled: false },
      },
    }),
    'utf8',
  );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
      defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true } },
    }),
  );

  const workersLoader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-r1-2', store, drivers: registry, signals, runsDir: path.join(dir, 'runs'), worktreesDir: path.join(dir, 'wt') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open', requestId: 'req-r1-dis-bypass', brief: 'disabled bypass', projectPath: repoDir,
          members: [{ id: 'c1', role: 'advisor', profile: 'heavy-worker', adapter: 'agy-acp' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'worker_disabled',
    );
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open', requestId: 'req-r1-miss-bypass', brief: 'missing preset bypass', projectPath: repoDir,
          members: [{ id: 'c1', role: 'advisor', profile: 'custom-missing', adapter: 'agy-acp' }],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'worker_preset_missing',
    );

    const rlInput = {
      action: 'open', requestId: 'req-r1-rl-replay', policy: 'verify_loop', brief: 'review loop snapshot & replay', projectPath: repoDir, maxRuns: 6,
      members: [{ id: 'auth', role: 'author', access: 'write', profile: 'worker' }, { id: 'rev1', role: 'reviewer', access: 'read', profile: 'worker' }],
    };
    const started = (await service.handleCall({ op: 'case', input: rlInput })) as { caseId: string; runIds: string[]; replayed: boolean };
    assert.equal(started.replayed, false);
    const replayed = (await service.handleCall({ op: 'case', input: rlInput })) as { caseId: string; replayed: boolean };
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.caseId, started.caseId);

    await waitUntil(() => Boolean(store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' })?.runs.some((r) => r.memberId === 'rev1' && r.status === 'completed')));
    const revRun = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!.runs.find((r) => r.memberId === 'rev1')!;
    const revRunDetail = store.queryRunDetail(revRun.runId, 'internal_gather')!;
    assert.equal(revRunDetail.execution['snapshotVersion'], 1, '非首轮 review Run 必须保留冻结 executionSnapshot');
    assert.equal(revRunDetail.execution['registryRevision'], 3);

    fs.unlinkSync(workersPath);
    const afterDel = await workersLoader.loadHot();
    assert.equal(afterDel.source, 'default');
    assert.equal(afterDel.config.revision, 0);
    fs.writeFileSync(workersPath, '{corrupt', 'utf8');
    const afterCorrupt = await workersLoader.loadHot();
    assert.equal(afterCorrupt.source, 'fallback');
    assert.equal(afterCorrupt.config.revision, 0, 'ENOENT 后再遇损坏不得回退至删除前的旧快照');

    const emptyBin = path.join(dir, 'empty-bin');
    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyBin, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });
    const isolatedEnv = createNonWorkerEnv({
      PATH: emptyBin,
      Path: emptyBin,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      LOCALAPPDATA: emptyHome,
      HERMES_CLI_PATH: path.join(emptyBin, 'missing-hermes'),
    });
    const prodLayout = createRuntimeLayout({ profile: 'next', rootDir: dir, pluginDataDir: path.join(dir, 'prod-data'), tempDir: path.join(dir, 'prod-tmp'), env: isolatedEnv });
    const prodSidecar = await startSidecar({ layout: prodLayout, idleTimeoutMs: 0, env: isolatedEnv });
    try {
      const prodClient = new IpcClient({ host: prodSidecar.runtime.host, port: prodSidecar.runtime.port, expectedInstanceId: prodSidecar.runtime.instanceId, expectedProfile: 'next' });
      const fakeTry = await prodClient.request<{ ok: boolean; error?: { code?: string } }>({
        method: 'POST', path: '/v1/call', isWrite: true,
        body: { op: 'dispatch', input: { requestId: 'req-prod-no-fake', adapter: 'fake', brief: 'no fake', projectPath: repoDir } },
      });
      assert.equal(fakeTry.body.ok, false, '生产默认注册表严禁接受 fake 测试驱动');
      assert.equal(fakeTry.body.error?.code, ERROR_CODES.DRIVER_UNAVAILABLE);
    } finally {
      await prodSidecar.close();
    }
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R1-3：Hermes 单发预设 memoryScope 互斥、多成员真实 runId 对齐、ask_return 记忆键互斥与 Codex 轮内 ask_reply 固化 ephemeral:true', async () => {
  const dir = withTempDir('ovsr-g4-r1-hermes-');
  const repoDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(workersPath, JSON.stringify({ schemaVersion: 2, revision: 2, slots: { 'heavy-worker': { adapter: 'hermes-acp', memoryScope: 'project' } } }), 'utf8');

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const hermesCtrl = new Map<string, { settle: (text?: string) => void }>();
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createFakeDriver({
        id: 'hermes-acp',
        capabilities: { stop: 'protocol', inlinePeer: true, resumeSession: true, supportsWorktree: true, memoryIsolation: 'session_rules', defaultMemoryScope: 'case' },
        defaultScript: { autoSettle: false },
        onStart: (ctrl, ctx) => {
          hermesCtrl.set(ctx.runId, {
            settle: (text = 'hermes ok\n```ovsr-action\n{"action":"complete"}\n```') =>
              ctrl.settle({ status: 'completed', reportText: text, endTurnReceived: true }),
          });
        },
      }),
    )
    .registerAdapter(
      createFakeDriver({
        id: 'codex-gpt',
        capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsWorktree: true },
        defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'codex reply', endTurnReceived: true } },
      }),
    );

  const workersLoader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-r1-3', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    const d1 = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-h-preset-1', profile: 'heavy-worker', brief: 'first', projectPath: repoDir },
    })) as { caseId: string; runId: string };
    assert.ok(store.queryRunDetail(d1.runId, 'internal_gather')!.memoryKey?.startsWith('hermes:project:'));
    await assert.rejects(
      () => service.handleCall({ op: 'dispatch', input: { requestId: 'req-h-preset-2', profile: 'heavy-worker', brief: 'second', projectPath: repoDir } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'memory_busy',
    );
    await waitUntil(() => hermesCtrl.has(d1.runId));
    hermesCtrl.get(d1.runId)!.settle();
    await waitUntil(() => store.queryCaseStatus(d1.caseId)?.state === 'closed');

    const blindC = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-h-real-runid', brief: 'blind hermes real runId',
        projectPath: repoDir, blind: true,
        members: [{ id: 'h1', role: 'advisor', profile: 'hermes-acp', adapter: 'hermes-acp', memoryScope: 'project' }],
      },
    })) as { caseId: string; runIds: string[] };
    const blindRunId = blindC.runIds[0]!;
    assert.ok(store.queryRunDetail(blindRunId, 'internal_gather')!.memoryKey?.includes(blindRunId.slice(0, 12)));
    await waitUntil(() => hermesCtrl.has(blindRunId));
    hermesCtrl.get(blindRunId)!.settle();
    await waitUntil(() => store.queryCaseStatus(blindC.caseId)?.state === 'waiting');

    const askCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-h-ask-ret', policy: 'round_robin', blind: false, brief: 'hermes ask_peer -> ask_return',
        projectPath: repoDir, maxRuns: 8,
        members: [
          { id: 'h1', role: 'peer', profile: 'hermes-acp', adapter: 'hermes-acp', inlinePeer: false, canAsk: ['c2'] },
          { id: 'c2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    const h1RunId = askCase.runIds[0]!;
    await waitUntil(() => hermesCtrl.has(h1RunId));

    const inlineRes = store.reserveInlinePeerAsk({
      caseId: askCase.caseId, segment: 1, parentRunId: h1RunId, parentMemberId: 'h1', instanceId: 'sc-r1-3',
      toMemberId: 'c2', toAdapter: 'codex-gpt', workspaceId: store.queryRunDetail(h1RunId, 'internal_gather')!.workspaceId,
      question: 'inline q', inlineSeq: 1, parentStage: 'salon_turn',
    });
    const inlineChild = store.queryRunDetail(inlineRes.childRunId, 'internal_gather')!;
    assert.equal(inlineChild.input['ephemeral'], true, 'Codex 轮内 ask_reply 必须固化 input.ephemeral:true');
    assert.equal(inlineChild.binding['sessionMode'], 'ephemeral');
    store.settleRunAndAdvanceWithSavepoint({ runId: inlineRes.childRunId, instanceId: 'sc-r1-3', status: 'completed', reason: 'completed', stopEvidence: SETTLED_EV });

    hermesCtrl.get(h1RunId)!.settle('问同伴\n```ovsr-action\n{"action":"ask_peer","to":["c2"],"question":"帮我看下"}\n```');
    await waitUntil(() => (store.queryCaseDetail(askCase.caseId, { viewer: 'internal_gather' })?.runs.filter((r) => r.memberId === 'h1').length ?? 0) >= 2);
    const askReturnRun = store.queryCaseDetail(askCase.caseId, { viewer: 'internal_gather' })!.runs.filter((r) => r.memberId === 'h1')[1]!;
    assert.ok(store.queryRunDetail(askReturnRun.runId, 'internal_gather')!.memoryKey?.startsWith('hermes:case:'), 'Hermes ask_return 必须生成 memoryKey');
    await waitUntil(() => hermesCtrl.has(askReturnRun.runId));
    hermesCtrl.get(askReturnRun.runId)!.settle();
    await waitUntil(() => store.queryCaseStatus(askCase.caseId)?.state === 'waiting' || (store.queryCaseDetail(askCase.caseId, { viewer: 'internal_gather' })?.runs.length ?? 0) >= 4);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R1-4：Codex 双席争抢 Case 线程 BUSY、顺序 Salon 防串席、external_thread_activity 冷启丢弃旧线程、成员 ephemeral 续轮保持、混合 consult 不污染 AGY、AGY ask_reply 隔离与 salon_blind 齐卷零残留', async () => {
  const dir = withTempDir('ovsr-g4-r1-sess-');
  const repoDir = path.join(dir, 'repo');
  const wtDir = path.join(dir, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const codexContexts: DriverStartContextPort[] = [];
  const agyContexts: DriverStartContextPort[] = [];
  let codexSeq = 0;
  let agySeq = 0;
  let forceExternalActivityNext = false;
  let a2AskedOnce = false;

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createScriptedCodexAdapter(async (ctx) => {
        codexContexts.push(ctx);
        codexSeq += 1;
        if (forceExternalActivityNext) {
          forceExternalActivityNext = false;
          await ctx.hooks?.onBeforeSend?.({ binding: { threadId: ctx.threadId ?? 'thr-ext', ephemeral: false } });
          return { status: 'blocked', reason: 'external_thread_activity', preStartBlocked: true, stopEvidence: SETTLED_EV };
        }
        const tid = ctx.threadId ?? `thr-new-${codexSeq}`;
        const turnId = `turn-${codexSeq}`;
        await ctx.hooks?.onStarted?.({ binding: { ...(ctx.sessionMeta ?? {}), threadId: tid, turnId, ephemeral: ctx.ephemeral === true } });
        return {
          status: 'completed', reportText: `codex-${codexSeq}\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
          endTurnReceived: true, stopEvidence: SETTLED_EV,
          bindingPatch: { ...(ctx.sessionMeta ?? {}), threadId: tid, turnId, ephemeral: ctx.ephemeral === true },
        };
      }),
    )
    .registerAdapter({
      id: 'agy-acp', label: 'AGY Scripted', transport: 'acp', implemented: true,
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
      async probe() { return { id: 'agy-acp', available: true, reason: null, warnings: [] }; },
      async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
        agyContexts.push(ctx);
        agySeq += 1;
        if (ctx.sessionDir) fs.mkdirSync(ctx.sessionDir, { recursive: true });
        const acpId = ctx.resumeSessionId ?? `acp-sess-${agySeq}`;
        const text =
          ctx.memberId === 'a2' && !a2AskedOnce
            ? ((a2AskedOnce = true), 'a2 ask a1\n```ovsr-action\n{"action":"ask_peer","to":["a1"],"question":"临时问询"}\n```')
            : 'agy ok\n```ovsr-action\n{"action":"complete"}\n```';
        const outcome = (async (): Promise<DriverRunOutcomePort> => {
          const b = { ...(ctx.sessionMeta ?? {}), acpSessionId: acpId, ...(ctx.sessionDir ? { geminiDir: ctx.sessionDir } : {}), ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}) };
          await ctx.hooks?.onStarted?.({ binding: b });
          return { status: 'completed', reportText: text, endTurnReceived: true, stopEvidence: SETTLED_EV, bindingPatch: b };
        })();
        return { runId: ctx.runId, capabilities: this.capabilities, endTurnReceived: true, async stop() { return SETTLED_EV; }, wait: () => outcome };
      },
    });

  const engine = new CaseEngine({ instanceId: 'sc-r1-4', store, drivers: registry, signals, runsDir: path.join(dir, 'runs'), worktreesDir: wtDir });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. 双 Codex 普通 consult 共用 Case 级 threadId -> 立即 BUSY/session_busy
    await assert.rejects(
      () => service.handleCall({
        op: 'case',
        input: {
          action: 'open', requestId: 'req-r1-dual-thr', brief: 'dual codex shared thread',
          projectPath: repoDir, blind: false, threadId: 'thr-shared-case',
          members: [
            { id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' },
            { id: 'c2', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' },
          ],
        },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );

    // 2. 顺序 Salon 仅首席有 Case 级 threadId：第一席进 thr-seq-1，第二席绝不串入
    const seqSalon = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-seq-salon', policy: 'round_robin', blind: false, brief: 'seq salon no bleed',
        projectPath: repoDir, maxRuns: 4, threadId: 'thr-seq-1',
        members: [
          { id: 's1', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
          { id: 's2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(seqSalon.caseId)?.state === 'waiting');
    assert.equal(codexContexts.find((c) => c.caseId === seqSalon.caseId && c.memberId === 's1')!.threadId, 'thr-seq-1');
    assert.equal(codexContexts.find((c) => c.caseId === seqSalon.caseId && c.memberId === 's2')!.threadId, undefined);

    // 3. 成员显式 threadId 遇 external_thread_activity -> 下一轮 prior_blocked 冷启丢弃旧 threadId
    forceExternalActivityNext = true;
    const extCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-ext-drop', brief: 'ext activity drop stale thread',
        projectPath: repoDir, blind: false, maxRuns: 4,
        members: [{ id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr-dirty-ext' }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(extCase.caseId)?.state === 'waiting');
    await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'req-r1-ext-drop-2', caseId: extCase.caseId, expectedRevision: store.queryCaseStatus(extCase.caseId)!.revision, next: 'continue', targetMembers: ['c1'], message: 'retry' },
    });
    await waitUntil(() => codexContexts.filter((c) => c.caseId === extCase.caseId).length >= 2);
    await waitUntil(() => store.queryCaseStatus(extCase.caseId)?.state === 'waiting');
    const extRound2 = codexContexts.filter((c) => c.caseId === extCase.caseId)[1]!;
    assert.equal(extRound2.threadId, undefined, 'prior_blocked 冷启严禁继续携已发生外部活动的原线程投递');
    assert.equal(extRound2.sessionMeta?.['sessionResetReason'], 'prior_blocked');

    // 4. 成员级 ephemeral 在第 2 轮不反转（双向：Case true + 成员 false 保持持久；Case false + 成员 true 保持临时）+ 混合 consult 不污染 AGY
    const mixedC = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-mixed-eph', brief: 'member ephemeral persistence + agy unpolluted',
        projectPath: repoDir, blind: false, ephemeral: true, maxRuns: 8,
        members: [
          { id: 'c_pers', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', ephemeral: false },
          { id: 'a1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(mixedC.caseId)?.state === 'waiting');
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step', requestId: 'req-r1-mixed-eph-2', caseId: mixedC.caseId,
        expectedRevision: store.queryCaseStatus(mixedC.caseId)!.revision,
        next: 'continue', targetMembers: ['c_pers', 'a1'], message: 'round 2',
      },
    });
    await waitUntil(() => codexContexts.filter((c) => c.caseId === mixedC.caseId).length >= 2 && agyContexts.filter((c) => c.caseId === mixedC.caseId).length >= 2);
    await waitUntil(() => store.queryCaseStatus(mixedC.caseId)?.state === 'waiting');
    const cPers2 = codexContexts.filter((c) => c.caseId === mixedC.caseId)[1]!;
    const a1Round2 = agyContexts.filter((c) => c.caseId === mixedC.caseId)[1]!;
    assert.equal(cPers2.ephemeral, false, '成员显式 ephemeral:false 第 2 轮不得反转');
    assert.ok(cPers2.sessionMeta?.['resumedFromRunId'], '成员显式 ephemeral:false 第 2 轮应续聊原线程');
    assert.ok(cPers2.expectedLastTurnId);
    assert.ok(a1Round2.resumeSessionId, '混合 consult 的 Case ephemeral:true 不得污染 AGY 阻止第 2 轮续聊');

    const memEphCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-mem-eph-true', brief: 'case false + member true stays ephemeral',
        projectPath: repoDir, blind: false, ephemeral: false, maxRuns: 6,
        members: [{ id: 'c_eph', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', ephemeral: true }],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(memEphCase.caseId)?.state === 'waiting');
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step', requestId: 'req-r1-mem-eph-true-2', caseId: memEphCase.caseId,
        expectedRevision: store.queryCaseStatus(memEphCase.caseId)!.revision,
        next: 'continue', targetMembers: ['c_eph'], message: 'round 2',
      },
    });
    await waitUntil(() => codexContexts.filter((c) => c.caseId === memEphCase.caseId).length >= 2);
    await waitUntil(() => store.queryCaseStatus(memEphCase.caseId)?.state === 'waiting');
    const cEph2 = codexContexts.filter((c) => c.caseId === memEphCase.caseId)[1]!;
    assert.equal(cEph2.ephemeral, true, 'Case 显式 false 且成员显式 true 时第 2 轮不得反转为持久');

    // 5. AGY 顺序 Salon 中的 ask_reply 必须隔离（不复用主 agy-dir 与 resumeSessionId）
    const agyAskSalon = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-agy-ask', policy: 'round_robin', blind: false, brief: 'agy ask_reply isolated',
        projectPath: repoDir, maxRuns: 8,
        members: [
          { id: 'a1', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp', inlinePeer: false },
          { id: 'a2', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp', inlinePeer: false, canAsk: ['a1'] },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(agyAskSalon.caseId)?.state === 'waiting');
    const agySalonRuns = agyContexts.filter((c) => c.caseId === agyAskSalon.caseId);
    assert.ok(agySalonRuns.length >= 3, `预期至少 3 轮（a1 -> a2 ask -> a1 ask_reply），实得 ${agySalonRuns.length}`);
    const a1AskReplyCtx = agySalonRuns[2]!;
    assert.equal(a1AskReplyCtx.memberId, 'a1');
    assert.equal(a1AskReplyCtx.keepSessionDir, false, 'AGY ask_reply 严禁复用主持久目录');
    assert.equal(a1AskReplyCtx.resumeSessionId, undefined, 'AGY ask_reply 严禁复用主会话 resumeSessionId');
    assert.equal(a1AskReplyCtx.sessionKey, undefined, 'AGY ask_reply 不得继承主 agy-dir 锁键');

    // 6. salon_blind 齐卷同事务推进 salon_turn：不残留 sessionResetReason:'prior_blind_unpublished'
    const blindToTurn = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open', requestId: 'req-r1-blind-unlock', policy: 'round_robin', blind: true, brief: 'blind unlock clean',
        projectPath: repoDir, maxRuns: 6,
        members: [
          { id: 'p1', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
          { id: 'p2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(blindToTurn.caseId)?.state === 'waiting');
    const p1Turn2 = store.queryCaseDetail(blindToTurn.caseId, { viewer: 'internal_gather' })!.runs.filter((r) => r.memberId === 'p1')[1]!;
    const p1Turn2Detail = store.queryRunDetail(p1Turn2.runId, 'internal_gather')!;
    assert.ok(p1Turn2Detail.binding['resumedFromRunId'], 'salon_turn 第 2 轮应成功续聊盲写 seed');
    assert.equal(p1Turn2Detail.binding['sessionResetReason'], null, '齐卷同事务推进不得残留 prior_blind_unpublished');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R1-5：历史 V5 样本 A/B 读视图严格一致（广播缺失 replies 不误判通过、step 只读拒收），且 V6 房间 step 推进一致', async () => {
  const dir = withTempDir('ovsr-g4-r1-leg-res-');
  const repoDir = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  fs.mkdirSync(repoDir, { recursive: true });
  (await openStore(dbPath)).close();

  const { DatabaseSync } = (await import('node:sqlite')) as { DatabaseSync: new (p: string) => { prepare(sql: string): { run(...args: unknown[]): { lastInsertRowid: number | bigint } }; close(): void } };
  const rawDb = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  const v6Cfg = JSON.stringify({
    v6: { version: 6, kind: 'room', policy: 'verify_loop', blind: true, nextInlineSlot: 3, rosterRevision: 0, removedMemberIds: [] },
  });
  const bMembers = JSON.stringify([
    { id: 'author', seatKind: 'inline', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write', purpose: 'implement' },
    { id: 'r1', seatKind: 'inline', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'review' },
    { id: 'r2', seatKind: 'inline', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'review' },
  ]);
  const aMembers = JSON.stringify([
    { id: 'author', seatKind: 'inline', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write', purpose: 'implement' },
    { id: 'r1', seatKind: 'inline', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read', purpose: 'review' },
  ]);

  const seedB = (id: string, cfgJson: string) => {
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES (?, 'review_loop', 'proj-leg', ?, '缺失 replies', 'b-miss', ?, ?, 'waiting', 'review_completed', 3, 1, 6, '{}', 0, 0, ?, ?)`,
    ).run(id, repoDir, cfgJson, bMembers, now, now);
    const del = Number(rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, from_member, payload_json, created_at) VALUES (?, 1, 'delivery', 'author', '{"effective":true}', ?)`).run(id, now).lastInsertRowid);
    const sol = Number(rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at) VALUES (?, 1, 'question', '["r1","r2"]', '{"kind":"solicit","stage":"review","independentReview":true}', ?)`).run(id, now).lastInsertRowid);
    rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, payload_json, created_at) VALUES (?, 1, 'reply', 'r1', ?, '{"action":{"action":"complete","outcome":"approve"}}', ?)`).run(id, sol, now);
    rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, ref_post_id, payload_json, created_at) VALUES (?, 1, 'gather', ?, '{"kind":"gather","independentReview":true}', ?)`).run(id, sol, now);
    rawDb.prepare(`UPDATE cases SET current_v = ?, current_q = ? WHERE id = ?`).run(del, sol, id);
  };
  const seedA = (id: string, runId: string, cfgJson: string) => {
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES (?, 'review_loop', 'proj-leg', ?, 'rework_unknown', 'a-res', ?, ?, 'waiting', 'rework_unknown', 4, 2, 6, '{}', 0, 0, ?, ?)`,
    ).run(id, repoDir, cfgJson, aMembers, now, now);
    const del = Number(rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, from_member, payload_json, created_at) VALUES (?, 1, 'delivery', 'author', '{"effective":true}', ?)`).run(id, now).lastInsertRowid);
    const sol = Number(rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at) VALUES (?, 1, 'question', '["r1"]', ?, ?)`).run(id, JSON.stringify({ kind: 'solicit', stage: 'review', independentReview: true, deliveryPostId: del }), now).lastInsertRowid);
    rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, ref_post_id, payload_json, created_at) VALUES (?, 1, 'gather', ?, ?, ?)`).run(id, sol, JSON.stringify({ kind: 'gather', solicitPostId: sol, deliveryPostId: del, independentReview: true, replies: [{ fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'changes_requested' } } }] }), now);
    rawDb.prepare(`UPDATE cases SET current_v = ?, current_q = ? WHERE id = ?`).run(del, sol, id);
    rawDb.prepare(`INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, reason, send_state, created_at, updated_at, ended_at, released_at) VALUES (?, ?, 2, 'author', 'agy-acp', 'rework', 'write', 'old-sc', '{"turnContext":{"stage":"rework","cycle":1}}', '{}', '{}', 'unknown', 'stop_failed', 'bound', ?, ?, ?, ?)`).run(runId, id, now, now, now, now);
  };
  seedB('case-leg-b-miss', '{}');
  seedA('case-leg-a-res', 'run-leg-a-uk', '{}');
  seedB('case-v6-b-miss', v6Cfg);
  seedA('case-v6-a-res', 'run-v6-a-uk', v6Cfg);
  rawDb.close();

  const store = await openStore(dbPath);
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createFakeDriver({ id: 'agy-acp', capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsWorktree: true }, defaultScript: { autoSettle: false } }),
  );
  const engine = new CaseEngine({ instanceId: 'sc-r1-5', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    // 1. 历史 V5 样本 A/B 读视图一致，且 step 严格只读拒收
    const bSt = store.queryCaseStatus('case-leg-b-miss')!;
    assert.equal(bSt.exit?.class, 'needs_ruling');
    assert.equal(bSt.exit?.reason, 'review_unverified', 'broadcast 缺失 replies 严禁回查散落 reply 误判 review_approved');
    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { action: 'step', requestId: 'req-r1-leg-b-ro', caseId: 'case-leg-b-miss', expectedRevision: bSt.revision, next: 'review' } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED && err.reason === 'legacy_v5_case_readonly',
    );
    const aSt = store.queryCaseStatus('case-leg-a-res')!;
    assert.equal(aSt.exit?.class, 'fault');
    assert.equal(aSt.exit?.reason, 'rework_unknown');
    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { action: 'step', requestId: 'req-r1-leg-a-ro', caseId: 'case-leg-a-res', expectedRevision: aSt.revision, next: 'retry' } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED && err.reason === 'legacy_v5_case_readonly',
    );

    // 2. V6 房间 step 推进与读视图一致
    const v6bSt = store.queryCaseStatus('case-v6-b-miss')!;
    const v6bResumed = (await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'req-r1-v6-b-step', caseId: 'case-v6-b-miss', expectedRevision: v6bSt.revision, next: 'review', message: '请重新核实评审' },
    })) as { runIds: string[] };
    assert.deepEqual(v6bResumed.runIds.map((id) => store.queryRunDetail(id, 'internal_gather')!.memberId).sort(), ['r1', 'r2']);

    const v6aSt = store.queryCaseStatus('case-v6-a-res')!;
    const v6aResumed = (await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'req-r1-v6-a-step', caseId: 'case-v6-a-res', expectedRevision: v6aSt.revision, next: 'retry', message: '重试返工' },
    })) as { runIds: string[] };
    assert.equal(v6aResumed.runIds.length, 1);
    assert.equal(store.queryRunDetail(v6aResumed.runIds[0]!, 'internal_gather')?.memberId, 'author');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
