// tests/integration/worker-comm-peer-shutdown.test.ts — Wave 2 虚拟时钟预留扣时、cleanupParent 中断挂起预检与停机等待迟到子 Run 停稳回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  compileCasePlan,
  type DriverPort,
  type DriverProbeResult,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { STATIC_DRIVER_CAPABILITIES } from '@ovsr/drivers';
import { createSignalsStore, foldPathKey, normalizeWinPath } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, PeerInlineHub, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string) {
  return {
    cwd: normalizeWinPath(dir),
    checkoutRoot: dir,
    checkoutKey: `git:${foldPathKey(dir)}`,
    repoKey: `git:${foldPathKey(dir)}/.git`,
    cwdRel: '.',
    gitState: 'git' as const,
  };
}

function makeControlledDriver(params: {
  readonly onStart?: (ctx: DriverStartContextPort, settle: (o: DriverRunOutcomePort) => void) => void;
  readonly onStop?: (ctx: DriverStartContextPort, settle: (o: DriverRunOutcomePort) => void) => void;
}): DriverPort {
  const staticCaps = STATIC_DRIVER_CAPABILITIES['agy-acp'];
  return {
    id: 'agy-acp',
    capabilities: { stop: staticCaps.stop },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      let resolveWait!: (o: DriverRunOutcomePort) => void;
      let done = false;
      const settle = (o: DriverRunOutcomePort) => {
        if (done) return;
        done = true;
        resolveWait(o);
      };
      const waitPromise = new Promise<DriverRunOutcomePort>((resolve) => {
        resolveWait = resolve;
      });
      queueMicrotask(() => params.onStart?.(ctx, settle));
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: false,
        async stop(): Promise<StopEvidence | null> {
          if (params.onStop) {
            params.onStop(ctx, settle);
          } else {
            settle({
              status: 'cancelled',
              reason: 'user_stop',
              stopEvidence: {
                protocolStop: true,
                forced: false,
                killExit: null,
                exitSeen: true,
                closeSeen: true,
                residualRisk: null,
              },
            });
          }
          return {
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          };
        },
        wait: () => waitPromise,
      };
    },
  };
}

function makeRegistry(
  driver: DriverPort,
  probeFn?: (id: string, opts?: { readonly timeoutMs?: number }) => Promise<DriverProbeResult>,
): DriverRegistryPort {
  return {
    hasAdapter: (id) => id === driver.id,
    getAdapter: () => driver,
    ...(probeFn ? { probe: probeFn } : {}),
    resolveEffectiveCapabilities: () => ({
      ok: true,
      capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
      unsatisfied: [],
      warnings: [],
    }),
    disposeAll: async () => {},
  };
}

test('Wave 2：预留扣时与过线迟到拒绝、cleanupParent 中断挂起预检及停机等待迟到子 Run 停稳', async () => {
  // 1) P1-4：虚拟时钟下扣除 reserveInlinePeerAsk 耗时，且 notifyInlineChildSettled 超 askDeadlineAt 必返 PEER_TIMEOUT
  const dir1 = makeTempDir('ovsr-w2-vclock-');
  const rawStore = await openStore(path.join(dir1, 'overseer-v4.sqlite'));
  let vNow = 2_000_000;
  let reserveCostMs = 25;
  const storeProxy = new Proxy(rawStore, {
    get(target, prop) {
      if (prop === 'reserveInlinePeerAsk') {
        return (input: Parameters<typeof rawStore.reserveInlinePeerAsk>[0]) => {
          vNow += reserveCostMs;
          return target.reserveInlinePeerAsk(input);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  let hangProbe = false;
  let probeStarted = false;
  let releaseProbe: (() => void) | null = null;
  const launchedIds: string[] = [];
  const hub = new PeerInlineHub({
    instanceId: 'sc-vc',
    store: storeProxy,
    drivers: makeRegistry(makeControlledDriver({}), async () => {
      probeStarted = true;
      if (hangProbe) {
        await new Promise<void>((resolve) => {
          releaseProbe = resolve;
        });
      }
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
      };
    }),
    launchChildRun: (req) => {
      launchedIds.push(req.childRunId);
      return true;
    },
    cancelChildRun: () => {},
    now: () => vNow,
  });
  hub.setEndpoint({ port: 12345, profile: 'next', mcpEntryPath: 'fake' });
  try {
    const planInput = {
      template: 'review_loop' as const,
      title: 'vc',
      brief: 'vc',
      maxRuns: 10,
      peerMode: 'inline' as const,
      members: [
        { id: 'm1', role: 'author' as const, access: 'write' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const, canAsk: ['a1', 'a2', 'a3'] },
        { id: 'a1', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
        { id: 'a2', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
        { id: 'a3', role: 'advisor' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
        { id: 'rev', role: 'reviewer' as const, access: 'read' as const, workerId: 'agy-acp', adapter: 'agy-acp' as const },
      ],
    };
    const s = rawStore.startMultiMemberCase({
      requestId: 'req-vc',
      caseId: 'case-vc',
      instanceId: 'sc-vc',
      projectId: 'p1',
      projectRoot: dir1,
      frozenCwd: dir1,
      workspace: makeWs(dir1),
      runIdsByMember: { m1: 'run-vc-m1' },
      planInput,
    });
    const plan = compileCasePlan(planInput);
    const prep = hub.prepareForParentRun({
      parentRunId: 'run-vc-m1',
      caseId: s.caseId,
      segment: 1,
      plan,
      member: plan.members[0]!,
      turnContext: { stage: 'implement' },
      workspaceId: null,
      deadlineAt: vNow + 10_000,
    });

    // 1a) reserve 消耗 25ms（总 40ms），随后答卷在 vNow > askDeadlineAt 抵达 -> 必须按 PEER_TIMEOUT 拒绝而非成功返回
    reserveCostMs = 25;
    const askLate = hub.handlePeerAsk(
      { parentRunId: 'run-vc-m1', token: prep.token!, to: 'a1', question: 'q1', timeoutMs: 40 },
      { isDraining: () => false },
    );
    await new Promise((r) => setTimeout(r, 5));
    const child1 = launchedIds[0]!;
    assert.ok(child1);
    vNow += 20;
    hub.notifyInlineChildSettled({
      childRunId: child1,
      parentRunId: 'run-vc-m1',
      status: 'completed',
      reason: 'end_turn',
      replyPostId: 99,
      fullReportText: 'late ok',
    });
    await assert.rejects(
      () => askLate,
      (err: unknown) => err instanceof ContractError && err.reason === 'PEER_TIMEOUT',
    );

    // 1b) reserve 消耗 25ms 已超过 20ms 总预算 -> 交接后立即以 0ms PEER_TIMEOUT 拒绝
    reserveCostMs = 25;
    await assert.rejects(
      () =>
        hub.handlePeerAsk(
          { parentRunId: 'run-vc-m1', token: prep.token!, to: 'a2', question: 'q2', timeoutMs: 20 },
          { isDraining: () => false },
        ),
      (err: unknown) =>
        err instanceof ContractError && err.reason === 'PEER_TIMEOUT' && err.message.includes('0ms'),
    );

    // 2) P2-1：cleanupParent 立即中断挂起中的预检并返回 PARENT_STOPPED
    hangProbe = true;
    const askHang = hub.handlePeerAsk(
      { parentRunId: 'run-vc-m1', token: prep.token!, to: 'a3', question: 'q3', timeoutMs: 5_000 },
      { isDraining: () => false },
    );
    for (let i = 0; i < 30 && !probeStarted; i += 1) await new Promise((r) => setTimeout(r, 5));
    hub.cleanupParent('run-vc-m1');
    await assert.rejects(
      () => askHang,
      (err: unknown) => err instanceof ContractError && err.reason === 'PARENT_STOPPED',
    );
  } finally {
    const r = releaseProbe as (() => void) | null;
    r?.();
    rawStore.close();
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // 3) P2-5：disposeAll 同时取消活跃等待子 Run 与已超时仅剩 #childToParent 的迟到子 Run，并在返回前等本地可停止子 Run 落 cancelled
  const dir2 = makeTempDir('ovsr-w2-shut-');
  const store2 = await openStore(path.join(dir2, 'overseer-v4.sqlite'));
  const signals2 = createSignalsStore(path.join(dir2, 'signals'));
  const settlers = new Map<string, (o: DriverRunOutcomePort) => void>();
  const stopped: string[] = [];
  const driver2 = makeControlledDriver({
    onStart: (ctx, settle) => {
      settlers.set(ctx.runId, settle);
    },
    onStop: (ctx, settle) => {
      stopped.push(ctx.runId);
      setTimeout(() => {
        settle({
          status: 'cancelled',
          reason: 'user_stop',
          stopEvidence: {
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          },
        });
      }, 25);
    },
  });
  const reg2 = makeRegistry(driver2);
  const engine2 = new CaseEngine({
    instanceId: 'sc-shut',
    store: store2,
    drivers: reg2,
    signals: signals2,
    runsDir: path.join(dir2, 'runs'),
    peerInlineWaitMs: 5_000,
  });
  const svc2 = new SidecarService({ engine: engine2, store: store2, drivers: reg2, runsDir: path.join(dir2, 'runs') });
  engine2.setPeerServerEndpoint({ port: 12345, mcpEntryPath: 'fake', profile: 'next' });
  try {
    const st = (await svc2.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-shut',
        template: 'review_loop',
        title: 'shut',
        brief: 'shut',
        projectPath: dir2,
        maxRuns: 10,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['a1', 'a2'] },
          { id: 'a1', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'a2', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    })) as { readonly runIds: readonly string[] };
    const parentId = st.runIds[0]!;
    for (let i = 0; i < 40 && !engine2.getPeerTokenForTest(parentId); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const tok = engine2.getPeerTokenForTest(parentId)!;
    let lateChildId = '';
    const keepAlive = setTimeout(() => {}, 500);
    try {
      await engine2.handleInlinePeerAsk(
        { parentRunId: parentId, token: tok, to: 'a1', question: 'late', timeoutMs: 25 },
        { isDraining: () => false },
      );
    } catch (e) {
      lateChildId = String((e as ContractError).details?.['childRunId'] ?? '');
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(lateChildId);
    const activeAsk = engine2.handleInlinePeerAsk(
      { parentRunId: parentId, token: tok, to: 'a2', question: 'active', timeoutMs: 5_000 },
      { isDraining: () => false },
    );
    void activeAsk.catch(() => {});
    for (let i = 0; i < 40 && settlers.size < 3; i += 1) await new Promise((r) => setTimeout(r, 10));
    const activeChildId = [...settlers.keys()].find((id) => id !== parentId && id !== lateChildId)!;
    assert.ok(activeChildId);

    await engine2.disposeAll();
    assert.ok(stopped.includes(lateChildId), '停机须取消仅驻留 #childToParent 的迟到子 Run');
    assert.ok(stopped.includes(activeChildId), '停机须取消在途等待子 Run');
    assert.equal(store2.queryRunStatus(lateChildId)?.status, 'cancelled', 'disposeAll 返回前本地迟到子 Run 须已停稳');
    assert.equal(store2.queryRunStatus(activeChildId)?.status, 'cancelled', 'disposeAll 返回前本地活跃子 Run 须已停稳');
  } finally {
    await engine2.disposeAll();
    store2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
