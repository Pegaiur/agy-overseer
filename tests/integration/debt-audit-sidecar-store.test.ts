// tests/integration/debt-audit-sidecar-store.test.ts — 技术债移植集成回归（binding-sync、Git 两阶段停稳、早退/AGY 回收、Peer 启动失败、artifact 越界与 consult/salon 推进）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compileCasePlan,
  normalizeSingleDispatch,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  CODEX_APP_SERVER_ARGS,
  computePersistentGeminiDir,
  computePersistentSessionKey,
  createCodexGptDriver,
} from '@ovsr/drivers';
import { createSignalsStore, foldPathKey } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  PeerInlineHub,
  SidecarService,
  cleanupClosedCaseAgySessionDirs,
  sanitizeEngineLogText,
} from '@ovsr/sidecar';
import { extractSalonHistory } from '../../packages/sidecar/src/case-advance-history.ts';
import { resolveSourceRunFromStore } from '../../packages/sidecar/src/dispatch-context.ts';
import { createFsArtifactWriter } from '../../packages/sidecar/src/engine-helpers.ts';
import { makeRealTempDir } from '../support/test-fs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function makeTempDir(prefix: string): string {
  return makeRealTempDir(prefix);
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const CLEAN_STOP_EVIDENCE: StopEvidence = {
  protocolStop: false,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

function makeFakeDrivers(
  startFn: (ctx: DriverStartContextPort) => Promise<DriverRunHandlePort> | DriverRunHandlePort,
  capsOverride?: { readonly supportsImages?: boolean; readonly supportsWorktree?: boolean },
): DriverRegistryPort {
  const adapter: DriverPort = {
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    async start(ctx: DriverStartContextPort) {
      return await startFn(ctx);
    },
  };
  return {
    hasAdapter: () => true,
    getAdapter: () => adapter,
    disposeAll: async () => {},
    resolveEffectiveCapabilities: (_id, opts) => {
      const req = opts?.required ?? {};
      const unsatisfied: string[] = [];
      if (req.supportsImages && capsOverride?.supportsImages === false) unsatisfied.push('supportsImages');
      if (req.supportsWorktree && capsOverride?.supportsWorktree === false) unsatisfied.push('supportsWorktree');
      return {
        ok: unsatisfied.length === 0,
        unsatisfied,
        warnings: [],
        capabilities: {
          adapter: 'agy-acp',
          role: 'acp',
          stop: 'process',
          inlinePeer: true,
          resumeSession: true,
          supportsImages: capsOverride?.supportsImages !== false,
          supportsWorktree: capsOverride?.supportsWorktree !== false,
          memoryIsolation: 'none',
          defaultMemoryScope: null,
        },
        ...(unsatisfied.length > 0 ? { reason: 'capability_unsupported' } : {}),
      };
    },
  };
}

test('binding-sync 单事务落账：observed 同步至 execution、turn_id 与 codex-thread 派生、清 pendingThreadId 与线程冲突拦截', async () => {
  const dir = makeTempDir('ovsr-bsync-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const startA = store.startCase({
      requestId: 'req-bsync-a',
      canonicalIntent: JSON.stringify({ kind: 'a' }),
      caseId: 'case-bsync-a',
      runId: 'run-bsync-a',
      instanceId: 'sc-1',
      title: 'Codex persistent A',
      brief: 'brief a',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      inputPayload: { ephemeral: false },
    });
    assert.equal(startA.replayed, false);
    store.updateRunBinding({
      runId: 'run-bsync-a',
      instanceId: 'sc-1',
      binding: { pendingThreadId: 'th-pending-1' },
    });
    assert.equal(
      store.queryRunDetail('run-bsync-a', 'internal_gather')?.binding['pendingThreadId'],
      'th-pending-1',
    );

    // 真实绑定 threadId + turnId + observed：清 pendingThreadId、同步 execution.observed、turn_id 与 codex-thread:<id>
    store.updateRunBinding({
      runId: 'run-bsync-a',
      instanceId: 'sc-1',
      binding: {
        threadId: 'th-real-1',
        turnId: 'turn-1',
        observed: { model: 'gpt-5.3-codex', effort: 'high' },
      },
    });
    const detailA = store.queryRunDetail('run-bsync-a', 'internal_gather')!;
    assert.equal(detailA.binding['pendingThreadId'], undefined);
    assert.equal(detailA.binding['threadId'], 'th-real-1');
    assert.equal(detailA.turnId, 'turn-1');
    assert.equal(detailA.sessionKey, 'codex-thread:th-real-1');
    assert.deepEqual(detailA.execution['observed'], { model: 'gpt-5.3-codex', effort: 'high' });

    // 并发持久 Codex Run 试图绑定同一未释放 threadId -> 抛出 BUSY/session_busy（不撞裸 UNIQUE 异常）
    store.startCase({
      requestId: 'req-bsync-b',
      canonicalIntent: JSON.stringify({ kind: 'b' }),
      caseId: 'case-bsync-b',
      runId: 'run-bsync-b',
      instanceId: 'sc-1',
      title: 'Codex persistent B',
      brief: 'brief b',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      inputPayload: { ephemeral: false },
    });
    assert.throws(
      () =>
        store.updateRunBinding({
          runId: 'run-bsync-b',
          instanceId: 'sc-1',
          binding: { threadId: 'th-real-1' },
        }),
      (err: unknown) => (err as { code?: string; reason?: string })?.code === 'BUSY' && (err as { reason?: string })?.reason === 'session_busy',
    );

    // ephemeral Codex Run 绑定 threadId 时不派生 codex-thread session_key
    store.startCase({
      requestId: 'req-bsync-eph',
      canonicalIntent: JSON.stringify({ kind: 'eph' }),
      caseId: 'case-bsync-eph',
      runId: 'run-bsync-eph',
      instanceId: 'sc-1',
      title: 'Codex ephemeral',
      brief: 'brief eph',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      inputPayload: { ephemeral: true },
    });
    store.updateRunBinding({
      runId: 'run-bsync-eph',
      instanceId: 'sc-1',
      binding: { threadId: 'th-eph-99', ephemeral: true },
    });
    const detailEph = store.queryRunDetail('run-bsync-eph', 'internal_gather')!;
    assert.equal(detailEph.sessionKey, null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY 闭案会话目录回收：清理普通闭案槽位、保护未释放 unknown 占位与早退闭案自动清理 + 日志脱敏', async () => {
  const dir = makeTempDir('ovsr-agy-cleanup-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const worktreesDir = path.join(dir, 'worktrees');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  // 日志脱敏校验：遮蔽 Bearer / api_key / ANTIGRAVITY_CSRF_TOKEN 并剥离换行控制字符
  const redacted = sanitizeEngineLogText(
    new Error('auth failed Authorization: Bearer secretToken123456\nANTIGRAVITY_CSRF_TOKEN=xyz999 api_key=sk-abc'),
  );
  assert.equal(redacted.includes('secretToken123456'), false);
  assert.equal(redacted.includes('xyz999'), false);
  assert.equal(redacted.includes('sk-abc'), false);
  assert.equal(redacted.includes('\n'), false);

  const store = await openStore(dbPath);
  const signals = createSignalsStore(signalsDir);
  const drivers = makeFakeDrivers(() => {
    throw new Error('Authorization: Bearer superSecretToken999 start boom');
  });
  const engine = new CaseEngine({
    instanceId: 'sc-clean',
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
    worktreesDir,
  });

  try {
    // 1) 早退闭案（cancelled_before_send）自动触发闭案 AGY 持久会话目录清理并归零运行时计数
    const earlyCaseId = 'case-early-clean';
    const earlyDir = computePersistentGeminiDir(worktreesDir, earlyCaseId, 1);
    fs.mkdirSync(earlyDir, { recursive: true });
    fs.writeFileSync(path.join(earlyDir, 'state.json'), '{}', 'utf8');

    const started = engine.startSingleCase(
      {
        requestId: 'req-early-clean',
        canonicalIntent: JSON.stringify({ kind: 'early' }),
        caseId: earlyCaseId,
        runId: 'run-early-clean',
        instanceId: 'sc-clean',
        title: 'early exit test',
        brief: 'early exit',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'read',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: {
          cwd: dir,
          checkoutRoot: dir,
          checkoutKey: `dir:${dir.toLowerCase()}`,
          repoKey: `dir:${dir.toLowerCase()}`,
          cwdRel: '.',
          gitState: 'non_git',
        },
        sessionKey: computePersistentSessionKey(earlyCaseId, 1),
      },
      {
        cwd: dir,
        cwdRel: '.',
        ephemeralTriState: 'unspecified',
      },
    );
    assert.equal(started.replayed, false);
    await waitUntil(() => store.queryRunStatus('run-early-clean')?.status === 'unknown');
    // 驱动启动失败信息已脱敏
    const runDetail = store.queryRunDetail('run-early-clean', 'internal_gather')!;
    assert.equal(JSON.stringify(runDetail.result).includes('superSecretToken999'), false);

    // unknown 未释放前即使强行调用清理也不得删目录（锁保护）
    const skippedBeforeRelease = cleanupClosedCaseAgySessionDirs({ store, caseId: earlyCaseId, worktreesDir });
    assert.equal(skippedBeforeRelease.removedDirs.length, 0);
    assert.equal(fs.existsSync(earlyDir), true);

    // 显式 release + close 后清理并确认目录被回收
    store.releaseRun({ requestId: 'req-rel-early', runId: 'run-early-clean' });
    engine.closeCase({ requestId: 'req-close-early', caseId: earlyCaseId });
    assert.equal(fs.existsSync(earlyDir), false, '闭案后 AGY 持久会话目录应被安全回收');

    const counts = engine.getRuntimeCounts();
    assert.equal(counts.activeHandles, 0);
    assert.equal(counts.runTasks, 0);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PeerInlineHub 启动子运行失败时诚实结算 starting 子 Run、退还预算并归零 runtime counts', async () => {
  const dir = makeTempDir('ovsr-peer-fail-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const started = store.startMultiMemberCase({
      requestId: 'req-peer-fail',
      caseId: 'case-peer-fail',
      instanceId: 'sc-peer',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      runIdsByMember: { c1: 'run-parent-1' },
      planInput: {
        template: 'consult',
        title: 'consult peer fail',
        brief: 'brief',
        maxRuns: 5,
        peerMode: 'inline',
        independentReview: false,
        members: [
          { id: 'c1', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['c2'] },
          { id: 'c2', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    // 先结算 c2 主轮以通过目标席防重入校验，专项验证启动子运行失败时的诚实结算与退预算
    const c2MainRunId = started.runIds.find((rid) => rid !== 'run-parent-1')!;
    store.settleRunAndAdvanceWithSavepoint({
      runId: c2MainRunId,
      instanceId: 'sc-peer',
      status: 'completed',
      reason: 'completed',
    });
    const budgetBefore = store.queryCaseStatus(started.caseId)!.remainingRuns;

    const hub = new PeerInlineHub({
      instanceId: 'sc-peer',
      store,
      drivers: makeFakeDrivers(() => {
        throw new Error('unused');
      }),
      launchChildRun: () => false, // 模拟无法构造/拉起子运行
      cancelChildRun: () => {},
    });
    hub.setEndpoint({ port: 12345, profile: 'next', mcpEntryPath: 'fake' });
    const plan = compileCasePlan({
      template: 'consult',
      title: 'consult peer fail',
      brief: 'brief',
      maxRuns: 5,
      peerMode: 'inline',
      independentReview: false,
      members: [
        { id: 'c1', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['c2'] },
        { id: 'c2', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
      ],
    });
    const prep = hub.prepareForParentRun({
      parentRunId: 'run-parent-1',
      caseId: started.caseId,
      segment: 1,
      plan,
      member: plan.members[0]!,
      turnContext: { stage: 'consult' },
      workspaceId: null,
    });
    assert.equal(prep.inlinePeerActive, true);
    const server0 = prep.mcpServers![0] as { readonly args: readonly string[] };
    const token = server0.args.find((a) => a.startsWith('--token='))!.slice('--token='.length);

    await assert.rejects(
      () =>
        hub.handlePeerAsk(
          { parentRunId: 'run-parent-1', token, to: 'c2', question: 'need help' },
          { isDraining: () => false },
        ),
      (err: unknown) => (err as { reason?: string })?.reason === 'LAUNCH_FAILED',
    );

    // 预算已退还，且子 Run 已诚实结算为 blocked/launch_failed，waiters 与 childToParent 归零
    assert.equal(store.queryCaseStatus(started.caseId)!.remainingRuns, budgetBefore);
    const runs = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 20 })!.runs;
    const child = runs.find((r) => store.queryRunDetail(r.runId, 'internal_gather')?.input['inlinePeerAsk'] === true);
    assert.ok(child);
    assert.equal(child.status, 'blocked');
    assert.equal(child.reason, 'launch_failed');
    hub.cleanupParent('run-parent-1');
    assert.deepEqual(hub.getRuntimeCounts(), { grants: 0, childWaiters: 0, childToParent: 0 });
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SidecarService query(artifact) 透传 runsDir 拒绝越界产物读取（artifact_path_escape）', async () => {
  const dir = makeTempDir('ovsr-art-escape-');
  const runsDir = path.join(dir, 'runs');
  const outsideFile = path.join(dir, 'outside-secret.md');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'SECRET_DATA', 'utf8');

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const drivers = makeFakeDrivers((ctx) => ({
    runId: ctx.runId,
    capabilities: { stop: 'process' },
    endTurnReceived: false,
    wait: async () => ({ status: 'completed', reportText: 'ok' }),
    stop: async () => CLEAN_STOP_EVIDENCE,
    dispose: async () => {},
  }));
  const engine = new CaseEngine({ instanceId: 'sc-art', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });
  try {
    store.startCase({
      requestId: 'req-art-1',
      canonicalIntent: JSON.stringify({ kind: 'art' }),
      caseId: 'case-art-1',
      runId: 'run-art-1',
      instanceId: 'sc-art',
      title: 'art test',
      brief: 'art',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
    });
    store.commitRunSettlementAndAdvance({
      runId: 'run-art-1',
      instanceId: 'sc-art',
      status: 'completed',
      result: { reportPath: outsideFile, summary: 'done' },
    });

    await assert.rejects(
      () => service.handleCall({ op: 'query', input: { view: 'artifact', runId: 'run-art-1', kind: 'report' } }),
      (err: unknown) => (err as { reason?: string })?.reason === 'artifact_path_escape',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非盲 consult 活跃同侪期间 ask_reply 返 ask_human 延迟落账，齐卷后落 needs_ruling/ask_human；extractSalonHistory 跳过 ask_human 保留显式票', async () => {
  // 1) extractSalonHistory 跳过 ask_human，不把此前已投出的显式 complete 票清零
  const history = extractSalonHistory([
    {
      id: 1, caseId: 'c', segment: 1, kind: 'reply', fromMember: 'p1', toMembers: null,
      refPostId: null, sourceRunId: 'r1', requestId: null, receipt: null, createdAt: '2026-12-24T00:00:00Z',
      payload: {
        stage: 'salon_turn', round: 1, explicitComplete: true,
        parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      },
    },
    {
      id: 2, caseId: 'c', segment: 1, kind: 'reply', fromMember: 'p2', toMembers: null,
      refPostId: null, sourceRunId: 'r2', requestId: null, receipt: null, createdAt: '2026-12-24T00:01:00Z',
      payload: {
        stage: 'salon_turn', round: 1, explicitComplete: false,
        parsedAction: { ok: true, implicit: false, action: { action: 'ask_human', question: 'confirm?' } },
      },
    },
  ]);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.memberId, 'p1');
  assert.equal(history[0]!.explicitComplete, true);

  // 2) 非盲 consult 端到端：c1 ask_peer -> adv 回 ask_human 时 c2 仍在途 -> 延迟记录 ask_human -> c2 完成后落 needs_ruling/ask_human
  const dir = makeTempDir('ovsr-consult-defer-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  let resolveC2!: (outcome: DriverRunOutcomePort) => void;
  const c2Promise = new Promise<DriverRunOutcomePort>((r) => {
    resolveC2 = r;
  });

  const drivers = makeFakeDrivers((ctx) => ({
    runId: ctx.runId,
    capabilities: { stop: 'process' },
    endTurnReceived: false,
    wait: async () => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = rd.input['turnContext'] as { via?: string } | undefined;
      if (rd.memberId === 'c1') {
        return {
          status: 'completed',
          reportText: '先问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"核实下"}\n```',
        };
      }
      if (rd.memberId === 'adv') {
        if (tc?.via === 'ask_reply') {
          return {
            status: 'completed',
            reportText: '需人类拍板\n```ovsr-action\n{"action":"ask_human","question":"是否放行？"}\n```',
          };
        }
        return {
          status: 'completed',
          reportText: '初轮完成\n```ovsr-action\n{"action":"complete"}\n```',
        };
      }
      return await c2Promise;
    },
    stop: async () => CLEAN_STOP_EVIDENCE,
    dispose: async () => {},
  }));
  const engine = new CaseEngine({
    instanceId: 'sc-consult',
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });

  try {
    fs.writeFileSync(path.join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const started = engine.startMultiMemberCase({
      requestId: 'req-consult-defer',
      caseId: 'case-consult-defer',
      instanceId: 'sc-consult',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      planInput: {
        template: 'consult',
        title: 'consult defer ask_human',
        brief: 'consult brief',
        maxRuns: 8,
        peerMode: 'end_turn',
        independentReview: false,
        members: [
          { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });

    // 等 adv 的 ask_reply 完成后，c2 仍在运行，此时 Case 保持 running 绝不提前中断 c2
    await waitUntil(() => {
      const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 100 });
      if (!detail) return false;
      return detail.runs.some((r) => {
        if (r.memberId !== 'adv' || r.status !== 'completed') return false;
        const rd = store.queryRunDetail(r.runId, 'internal_gather');
        return (rd?.input['turnContext'] as { via?: string } | undefined)?.via === 'ask_reply';
      });
    });
    assert.equal(store.queryCaseStatus(started.caseId)!.state, 'running');

    // 放行 c2 正常完成 -> 整案落 waiting，exit 为 needs_ruling / ask_human（绝非 fault）
    resolveC2({ status: 'completed', reportText: 'c2 正常完成\n```ovsr-action\n{"action":"complete"}\n```' });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const st = store.queryCaseStatus(started.caseId)!;
    assert.equal(st.exit?.exitClass, 'needs_ruling');
    assert.equal(st.exit?.reason, 'ask_human');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('多成员顺序轮换目标驱动无图能力：Case 携带 imagePaths 推进至不支持图片驱动时按能力剥离并诚实披露', async () => {
  const dir = makeTempDir('ovsr-ho-cap-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const startedMembers: string[] = [];
  const seenByMember = new Map<string, { images?: unknown; imagePaths?: unknown; rawPrompt?: string }>();
  const drivers: DriverRegistryPort = {
    hasAdapter: () => true,
    disposeAll: async () => {},
    getAdapter: () => ({
      id: 'agy-acp',
      capabilities: { stop: 'process' },
      async start(ctx) {
        const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
        startedMembers.push(rd.memberId);
        seenByMember.set(rd.memberId, {
          images: ctx.images,
          imagePaths: ctx.imagePaths,
          rawPrompt: ctx.rawPrompt,
        });
        return {
          runId: ctx.runId,
          capabilities: { stop: 'process' },
          endTurnReceived: false,
          wait: async () => ({
            status: 'completed',
            reportText:
              rd.memberId === 'm1'
                ? '首席发言完毕\n```ovsr-action\n{"action":"complete"}\n```'
                : '已基于文本继续处理\n```ovsr-action\n{"action":"complete"}\n```',
          }),
          stop: async () => CLEAN_STOP_EVIDENCE,
          dispose: async () => {},
        };
      },
    }),
    resolveEffectiveCapabilities: (adapterId, opts) => {
      const caps = {
        adapter: adapterId as 'agy-acp' | 'codex-gpt',
        role: (adapterId === 'codex-gpt' ? 'gpt' : 'acp') as 'acp' | 'gpt',
        stop: (adapterId === 'codex-gpt' ? 'external' : 'process') as 'process' | 'external',
        inlinePeer: adapterId !== 'codex-gpt',
        resumeSession: true,
        supportsImages: adapterId !== 'codex-gpt',
        supportsWorktree: true,
        memoryIsolation: 'none' as const,
        defaultMemoryScope: null,
      };
      if (adapterId === 'codex-gpt' && opts?.required?.supportsImages) {
        return { ok: false, unsatisfied: ['supportsImages'], warnings: [], capabilities: caps, reason: 'capability_unsupported' };
      }
      return { ok: true, unsatisfied: [], warnings: [], capabilities: caps };
    },
  };

  const engine = new CaseEngine({
    instanceId: 'sc-ho',
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });

  try {
    fs.writeFileSync(path.join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const started = engine.startMultiMemberCase({
      requestId: 'req-ho-cap',
      caseId: 'case-ho-cap',
      instanceId: 'sc-ho',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        checkoutRoot: dir,
        checkoutKey: `dir:${dir.toLowerCase()}`,
        repoKey: `dir:${dir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      planInput: {
        template: 'salon',
        title: 'sequential image cap precheck',
        brief: 'brief',
        maxRuns: 6,
        startMode: 'sequential',
        peerMode: 'end_turn',
        imagePaths: [path.join(dir, 'img.png')],
        members: [
          { id: 'm1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
          { id: 'm2', role: 'peer', access: 'read', profile: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    });

    await waitUntil(() => startedMembers.includes('m2') && store.queryCaseStatus(started.caseId)?.state !== 'running');
    assert.ok(startedMembers.includes('m1') && startedMembers.includes('m2'), '无图能力目标席 m2 应放行轮换');
    assert.ok(Array.isArray(seenByMember.get('m1')?.images), 'm1 支持图片应正常透传');
    assert.equal(seenByMember.get('m2')?.images, undefined, 'm2 必须剥离 images');
    assert.equal(seenByMember.get('m2')?.imagePaths, undefined, 'm2 必须剥离 imagePaths');
    assert.ok(seenByMember.get('m2')?.rawPrompt?.includes('[未附图片附件说明]'), 'm2 必须诚实披露未附图片说明');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3 托管 Codex CaseEngine 回归：report.md 全程仅写 1 次、sourceRunId 跨 Run 读正常、Sidecar 写失败落 failed/artifact_write_failed', async () => {
  const dir = makeTempDir('ovsr-managed-codex-w3-');
  const runsDir = path.join(dir, 'runs-v4');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  const scenarioPath = path.join(dir, 'codex-scenario.json');
  const codexLogPath = path.join(dir, 'codex-log.json');
  const codexCounterPath = path.join(dir, 'codex-counter.txt');
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({
      logPath: codexLogPath,
      counterPath: codexCounterPath,
      startThreadId: 'thr-managed-w3',
      turnStartId: 'turn-managed-w3',
      agentItems: [
        { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '托管 Codex 唯一归档报告正文' },
      ],
    }),
    'utf8',
  );

  const resolvedSourceRunIds: string[] = [];
  const realCodex = createCodexGptDriver({
    resolveSourceRun: (sourceRunId) => {
      resolvedSourceRunIds.push(sourceRunId);
      return resolveSourceRunFromStore(store, runsDir, sourceRunId);
    },
    buildSpawnSpec: ({ defaultArgs, env }) => {
      assert.deepEqual(defaultArgs, CODEX_APP_SERVER_ARGS);
      return {
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
      };
    },
  });

  const capturedContexts: DriverStartContextPort[] = [];
  const driverOutcomes: DriverRunOutcomePort[] = [];
  const wrappedCodex: DriverPort = {
    id: 'codex-gpt',
    capabilities: realCodex.capabilities,
    async start(ctx) {
      capturedContexts.push(ctx);
      const handle = await realCodex.start(ctx);
      const origWait = handle.wait.bind(handle);
      return {
        ...handle,
        async wait() {
          const out = await origWait();
          driverOutcomes.push(out);
          return out;
        },
      };
    },
    dispose: realCodex.dispose,
  };
  const drivers: DriverRegistryPort = {
    getAdapter: () => wrappedCodex,
    hasAdapter: (id) => id === 'codex-gpt',
    async disposeAll() {
      await wrappedCodex.dispose?.();
    },
  };

  const engine = new CaseEngine({
    instanceId: 'sc-managed-w3',
    store,
    drivers,
    signals: createSignalsStore(signalsDir),
    runsDir,
    artifactWriter: createFsArtifactWriter(runsDir),
  });

  const workspace = {
    cwd: dir,
    checkoutRoot: dir,
    checkoutKey: `dir:${foldPathKey(dir)}`,
    repoKey: `dir:${foldPathKey(dir)}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  };

  try {
    // 1. 预置上游已完成 Run（R1），写入真实 report.md 作为跨 Run sourceRunId 来源
    const r1Plan = normalizeSingleDispatch({ brief: '上游来源任务', adapter: 'codex-gpt', purpose: 'consult' });
    const r1 = store.startCase({
      requestId: 'req-w3-r1',
      instanceId: 'sc-managed-w3',
      projectId: 'proj-w3',
      projectRoot: dir,
      frozenCwd: foldPathKey(dir),
      workspace,
      title: r1Plan.title,
      brief: r1Plan.brief,
      adapter: r1Plan.adapter,
      purpose: r1Plan.purpose,
      access: r1Plan.access,
      canonicalIntent: r1Plan.canonicalIntent,
    });
    const r1ReportPath = path.join(runsDir, r1.runId, 'report.md');
    fs.mkdirSync(path.dirname(r1ReportPath), { recursive: true });
    fs.writeFileSync(r1ReportPath, '历史来源报告哨兵-WAVE3-OK', 'utf8');
    store.commitRunSettlementAndAdvance({
      runId: r1.runId,
      instanceId: 'sc-managed-w3',
      status: 'completed',
      reason: 'completed',
      result: { artifactPath: r1ReportPath, summary: 'r1 done', preview: 'r1 done' },
    });

    // 2. 托管 Codex Run（R2）：引用 R1 sourceRunId，监听全部同步/异步写与改名调用
    const r2RunId = 'run-w3-managed-ok';
    const r2ReportPath = path.join(runsDir, r2RunId, 'report.md');
    let syncReportWrites = 0;
    let syncReportRenames = 0;
    let asyncReportTmpWrites = 0;
    let asyncReportRenames = 0;
    const origWriteFileSync = fs.writeFileSync;
    const origRenameSync = fs.renameSync;
    const origWriteFile = fsp.writeFile;
    const origRename = fsp.rename;

    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (typeof p === 'string' && path.resolve(p).startsWith(path.resolve(r2ReportPath))) {
        syncReportWrites += 1;
      }
      return origWriteFileSync(p, data, opts);
    }) as typeof fs.writeFileSync;
    fs.renameSync = ((oldP: fs.PathLike, newP: fs.PathLike) => {
      if (path.resolve(String(newP)) === path.resolve(r2ReportPath)) {
        syncReportRenames += 1;
      }
      return origRenameSync(oldP, newP);
    }) as typeof fs.renameSync;
    fsp.writeFile = (async (p: fs.PathLike, data: unknown, opts?: unknown) => {
      if (typeof p === 'string' && path.resolve(p).startsWith(`${path.resolve(r2ReportPath)}.`) && p.endsWith('.tmp')) {
        asyncReportTmpWrites += 1;
      }
      return origWriteFile(p as never, data as never, opts as never);
    }) as typeof fsp.writeFile;
    fsp.rename = (async (oldP: fs.PathLike, newP: fs.PathLike) => {
      if (path.resolve(String(newP)) === path.resolve(r2ReportPath)) {
        asyncReportRenames += 1;
      }
      return origRename(oldP, newP);
    }) as typeof fsp.rename;

    try {
      const r2Plan = normalizeSingleDispatch({
        brief: '基于上游报告继续审查',
        adapter: 'codex-gpt',
        purpose: 'consult',
        sourceRunId: r1.runId,
      });
      engine.startSingleCase(
        {
          requestId: 'req-w3-r2',
          runId: r2RunId,
          instanceId: 'sc-managed-w3',
          projectId: 'proj-w3',
          projectRoot: dir,
          frozenCwd: foldPathKey(dir),
          workspace,
          title: r2Plan.title,
          brief: r2Plan.brief,
          adapter: r2Plan.adapter,
          purpose: r2Plan.purpose,
          access: r2Plan.access,
          canonicalIntent: r2Plan.canonicalIntent,
        },
        { ephemeralTriState: 'ephemeral', cwd: dir, cwdRel: '.', sourceRunId: r1.runId },
      );
      await waitUntil(() => {
        const st = store.queryRunStatus(r2RunId)?.status;
        return st === 'completed' || st === 'failed' || st === 'blocked' || st === 'unknown' || st === 'cancelled';
      }, 10_000);
      const r2After = store.queryRunDetail(r2RunId, 'internal_gather');
      assert.equal(r2After?.status, 'completed', `R2 非预期终态：${JSON.stringify(r2After)}`);
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.renameSync = origRenameSync;
      fsp.writeFile = origWriteFile;
      fsp.rename = origRename;
    }

    assert.equal(syncReportWrites, 0, '托管 Codex 路径严禁驱动同步写 report.md 或 .tmp');
    assert.equal(syncReportRenames, 0, '托管 Codex 路径严禁同步改名 report.md');
    assert.equal(asyncReportTmpWrites, 1, 'report.md 临时文件全程只能异步写入 1 次');
    assert.equal(asyncReportRenames, 1, 'report.md 全程只能原子落盘 1 次');
    assert.equal(fs.readFileSync(r2ReportPath, 'utf8'), '托管 Codex 唯一归档报告正文');
    assert.deepEqual(fs.readdirSync(path.dirname(r2ReportPath)), ['report.md']);

    const r2Ctx = capturedContexts[0]!;
    assert.equal(r2Ctx.managedReportArchive, true);
    assert.equal(r2Ctx.runsDir, runsDir, '托管路径必须保留 runsDir 供驱动读取历史来源归档');
    assert.equal(r2Ctx.sourceRunId, r1.runId, 'CaseEngine 实际派发上下文必须透传 sourceRunId');
    assert.equal('reportPath' in (driverOutcomes[0]?.result ?? {}), false, '驱动零写盘时不得返回 reportPath');

    // 直接核验托管 R2 执行期间实际经驱动来源解析器读取 R1 report.md 并写入 turn/start 请求正文（非事后手动补入）
    assert.deepEqual(resolvedSourceRunIds, [r1.runId], '托管 R2 必须实际经驱动 resolveSourceRun 解析 R1');
    const r2Log = JSON.parse(fs.readFileSync(codexLogPath, 'utf8')) as {
      readonly paramsByMethod: Readonly<Record<string, readonly unknown[]>>;
    };
    const r2TurnStartParams = r2Log.paramsByMethod['turn/start'] ?? [];
    assert.equal(r2TurnStartParams.length, 1, '托管 R2 必须实际发出 1 次 turn/start 请求');
    assert.ok(
      JSON.stringify(r2TurnStartParams[0]).includes('历史来源报告哨兵-WAVE3-OK'),
      '托管 R2 实际发送的 turn/start 载荷必须包含 R1 历史 report.md 哨兵正文',
    );

    // 3. Sidecar 写失败（预建 report.md 目录触发 EISDIR）：驱动仍报 completed 且零写盘，Sidecar 结算为 failed/artifact_write_failed 并保 originalStatus/Reason='completed'
    const r3RunId = 'run-w3-managed-fail';
    fs.mkdirSync(path.join(runsDir, r3RunId, 'report.md'), { recursive: true });
    const r3Plan = normalizeSingleDispatch({ brief: '触发 Sidecar 归档失败', adapter: 'codex-gpt', purpose: 'consult' });
    engine.startSingleCase(
      {
        requestId: 'req-w3-r3',
        runId: r3RunId,
        instanceId: 'sc-managed-w3',
        projectId: 'proj-w3',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace,
        title: r3Plan.title,
        brief: r3Plan.brief,
        adapter: r3Plan.adapter,
        purpose: r3Plan.purpose,
        access: r3Plan.access,
        canonicalIntent: r3Plan.canonicalIntent,
      },
      { ephemeralTriState: 'ephemeral', cwd: dir, cwdRel: '.' },
    );
    await waitUntil(() => store.queryRunStatus(r3RunId)?.status === 'failed', 10_000);
    assert.equal(driverOutcomes[1]?.status, 'completed', '托管模式下写失败应发生在 Sidecar，而非驱动层');
    assert.equal('reportPath' in (driverOutcomes[1]?.result ?? {}), false);
    const r3Detail = store.queryRunDetail(r3RunId, 'internal_gather')!;
    assert.equal(r3Detail.status, 'failed');
    assert.equal(r3Detail.reason, 'artifact_write_failed');
    assert.equal(r3Detail.result?.['originalStatus'], 'completed');
    assert.equal(r3Detail.result?.['originalReason'], 'completed');
    assert.deepEqual(fs.readdirSync(path.join(runsDir, r3RunId)), ['report.md']);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
