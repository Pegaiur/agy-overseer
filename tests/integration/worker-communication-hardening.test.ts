// tests/integration/worker-communication-hardening.test.ts — Wave 2 轮内 PeerInlineHub 双向防重入、unknown 脱敏、可取消预检、HTTP 断连与停机排空回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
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
import {
  INSTANCE_ID_HEADER,
  PROFILE_HEADER,
  createSignalsStore,
  foldPathKey,
  normalizeWinPath,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, PeerInlineHub, SidecarService } from '@ovsr/sidecar';
import { createSidecarHttpServer } from '../../packages/sidecar/src/http-server.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string, cwdRel = '.') {
  return {
    cwd: cwdRel === '.' ? dir : normalizeWinPath(path.join(dir, cwdRel)),
    checkoutRoot: dir,
    checkoutKey: `git:${foldPathKey(dir)}`,
    repoKey: `git:${foldPathKey(dir)}/.git`,
    cwdRel,
    gitState: 'git' as const,
  };
}

function makeControlledDriver(params: {
  readonly id: 'agy-acp' | 'codex-gpt';
  readonly onStart?: (ctx: DriverStartContextPort, settle: (o: DriverRunOutcomePort) => void) => void;
  readonly onStop?: (ctx: DriverStartContextPort, settle: (o: DriverRunOutcomePort) => void) => void;
}): DriverPort {
  const { id } = params;
  const staticCaps = STATIC_DRIVER_CAPABILITIES[id];
  return {
    id,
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
          if (id === 'codex-gpt') return null;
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
  drivers: readonly DriverPort[],
  probeFn?: (id: string, opts?: { readonly timeoutMs?: number }) => Promise<DriverProbeResult>,
): DriverRegistryPort {
  const map = new Map(drivers.map((d) => [d.id, d]));
  return {
    hasAdapter: (id) => map.has(id),
    getAdapter: (id) => {
      const d = map.get(id);
      if (!d) throw new Error(`missing driver ${id}`);
      return d;
    },
    ...(probeFn ? { probe: probeFn } : {}),
    resolveEffectiveCapabilities: (id) => {
      const d = map.get(id);
      if (!d) throw new Error(`missing driver ${id}`);
      const staticCaps =
        d.id === 'codex-gpt' ? STATIC_DRIVER_CAPABILITIES['codex-gpt'] : STATIC_DRIVER_CAPABILITIES['agy-acp'];
      return {
        ok: true,
        capabilities: staticCaps,
        unsatisfied: [],
        warnings: [],
      };
    },
    disposeAll: async () => {},
  };
}

function postPeerAskRaw(port: number, payload: Record<string, unknown>): {
  readonly req: http.ClientRequest;
  readonly response: Promise<{ readonly status: number; readonly json: Record<string, unknown> }>;
} {
  const body = JSON.stringify(payload);
  let req!: http.ClientRequest;
  const response = new Promise<{ readonly status: number; readonly json: Record<string, unknown> }>(
    (resolve, reject) => {
      req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/peer-ask',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            try {
              resolve({
                status: res.statusCode ?? 0,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
              });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    },
  );
  return { req, response };
}

test('Wave 2：双向目标防重入、unknown 占位拦截脱敏与驱动预检零扣预算', async () => {
  const dir = makeTempDir('ovsr-w2-busy-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const ws = makeWs(dir);
    const started = store.startMultiMemberCase({
      requestId: 'req-w2-1',
      caseId: 'case-w2-1',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      runIdsByMember: { m1: 'run-w2-m1' },
      planInput: {
        template: 'review_loop',
        title: 'w2-test',
        brief: 'w2-brief',
        maxRuns: 8,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['adv', 'rev'] },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    });
    const initialBudget = store.queryCaseStatus(started.caseId)!.remainingRuns;

    // 预检失败（probe 返回不可用）不得写库或扣预算
    const hubUnavail = new PeerInlineHub({
      instanceId: 'sc-1',
      store,
      drivers: makeRegistry(
        [makeControlledDriver({ id: 'agy-acp' }), makeControlledDriver({ id: 'codex-gpt' })],
        async (id) =>
          id === 'codex-gpt'
            ? {
                id: 'codex-gpt',
                available: false,
                reason: 'codex_cli_missing',
                warnings: [],
                capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
              }
            : {
                id: 'agy-acp',
                available: true,
                reason: null,
                warnings: [],
                capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
              },
      ),
      launchChildRun: () => true,
      cancelChildRun: () => {},
    });
    hubUnavail.setEndpoint({ port: 12345, profile: 'next', mcpEntryPath: 'fake' });
    const plan = compileCasePlan({
      template: 'review_loop',
      title: 'w2-test',
      brief: 'w2-brief',
      maxRuns: 8,
      peerMode: 'inline',
      members: [
        { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['adv', 'rev'] },
        { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        { id: 'rev', role: 'reviewer', access: 'read', workerId: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    const prep = hubUnavail.prepareForParentRun({
      parentRunId: 'run-w2-m1',
      caseId: started.caseId,
      segment: 1,
      plan,
      member: plan.members[0]!,
      turnContext: { stage: 'implement' },
      workspaceId: null,
    });
    assert.equal(prep.inlinePeerActive, true);

    await assert.rejects(
      () =>
        hubUnavail.handlePeerAsk(
          { parentRunId: 'run-w2-m1', token: prep.token!, to: 'rev', question: 'check?' },
          { isDraining: () => false },
        ),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.DRIVER_UNAVAILABLE &&
        err.reason === 'codex_cli_missing',
    );
    assert.equal(store.queryCaseStatus(started.caseId)!.remainingRuns, initialBudget, '驱动预检失败不得扣减预算');

    // 2) 成功预留 adv 轮内子 Run -> 同目标第二次轮内问询必须报 BUSY/target_busy
    const inlineRes = store.reserveInlinePeerAsk({
      childRunId: 'run-w2-adv-child',
      caseId: started.caseId,
      segment: 1,
      parentRunId: 'run-w2-m1',
      parentMemberId: 'm1',
      instanceId: 'sc-1',
      toMemberId: 'adv',
      toAdapter: 'agy-acp',
      workspaceId: null,
      question: 'first ask',
      inlineSeq: 1,
      parentStage: 'implement',
    });
    assert.throws(
      () =>
        store.reserveInlinePeerAsk({
          childRunId: 'run-w2-adv-child-2',
          caseId: started.caseId,
          segment: 1,
          parentRunId: 'run-w2-m1',
          parentMemberId: 'm1',
          instanceId: 'sc-1',
          toMemberId: 'adv',
          toAdapter: 'agy-acp',
          workspaceId: null,
          question: 'second concurrent ask',
          inlineSeq: 2,
          parentStage: 'implement',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'target_busy' &&
        err.details?.['next'] === 'wait',
    );

    // 3) 反向并发重入（P1-4）：adv 仍有活跃轮内子 Run 时，后继预留针对 adv 必须命中可恢复 BUSY/target_busy 回滚且不强杀迟到子 Run
    const revAttempt = store.reserveCaseRuns({
      caseId: started.caseId,
      segment: 1,
      instanceId: 'sc-1',
      kind: 'resume',
      stage: 'implement',
      runs: [{ memberId: 'adv', adapter: 'agy-acp', purpose: 'consult', access: 'read' }],
    });
    assert.equal(revAttempt.ok, false);
    assert.equal(revAttempt.exitFact?.reason, 'target_busy');
    assert.equal(
      store.queryRunStatus(inlineRes.childRunId, 'internal_gather')?.status,
      'starting',
      '反向重入拦截不得强杀迟到轮内子 Run',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4) 独立验证 reserveInlinePeerAskTx 遇同案未释放 unknown 占位返回 STALE_CONTROL/unresolved_runs
  const dir2 = makeTempDir('ovsr-w2-unk-');
  const store2 = await openStore(path.join(dir2, 'overseer-v4.sqlite'));
  try {
    const ws = makeWs(dir2);
    const s2 = store2.startMultiMemberCase({
      requestId: 'req-w2-u',
      caseId: 'case-w2-u',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: dir2,
      frozenCwd: dir2,
      workspace: ws,
      runIdsByMember: { m1: 'run-u-m1' },
      planInput: {
        template: 'review_loop',
        title: 'u',
        brief: 'u',
        maxRuns: 8,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const child = store2.reserveInlinePeerAsk({
      childRunId: 'run-u-child',
      caseId: s2.caseId,
      segment: 1,
      parentRunId: 'run-u-m1',
      parentMemberId: 'm1',
      instanceId: 'sc-1',
      toMemberId: 'adv',
      toAdapter: 'agy-acp',
      workspaceId: null,
      question: 'q',
      inlineSeq: 1,
      parentStage: 'implement',
    });
    store2.settleRunAndAdvanceWithSavepoint({
      runId: child.childRunId,
      instanceId: 'sc-1',
      status: 'unknown',
      reason: 'process_exit_unverified',
    });
    assert.throws(
      () =>
        store2.reserveInlinePeerAsk({
          childRunId: 'run-u-child-2',
          caseId: s2.caseId,
          segment: 1,
          parentRunId: 'run-u-m1',
          parentMemberId: 'm1',
          instanceId: 'sc-1',
          toMemberId: 'adv',
          toAdapter: 'agy-acp',
          workspaceId: null,
          question: 'q2',
          inlineSeq: 2,
          parentStage: 'implement',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'unresolved_runs' &&
        Array.isArray(err.details?.['unresolvedRunIds']) &&
        (err.details['unresolvedRunIds'] as string[]).includes('run-u-child'),
    );
  } finally {
    store2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('Wave 2：真实 HTTP /v1/peer-ask 慢预检受 askDeadlineAt 封顶、客户端断连取消子 Run 与停机 503 排空', async () => {
  const dir = makeTempDir('ovsr-w2-http-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const childSettlers = new Map<string, (o: DriverRunOutcomePort) => void>();
  const stoppedChildIds: string[] = [];
  let probeDelayMs = 80;
  let releaseHangingProbe: (() => void) | null = null;
  let hangNextProbe = false;

  const agyDriver = makeControlledDriver({
    id: 'agy-acp',
    onStart: (ctx, settle) => {
      childSettlers.set(ctx.runId, settle);
    },
    onStop: (ctx, settle) => {
      stoppedChildIds.push(ctx.runId);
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
    },
  });
  const registry = makeRegistry([agyDriver], async () => {
    if (hangNextProbe) {
      await new Promise<void>((resolve) => {
        releaseHangingProbe = resolve;
      });
    } else if (probeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, probeDelayMs));
    }
    return {
      id: 'agy-acp',
      available: true,
      reason: null,
      warnings: [],
      capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    };
  });
  const engine = new CaseEngine({
    instanceId: 'sc-w2-http',
    store,
    drivers: registry,
    signals,
    runsDir: path.join(dir, 'runs'),
    peerInlineWaitMs: 5_000,
  });
  const service = new SidecarService({ engine, store, drivers: registry, runsDir: path.join(dir, 'runs') });
  const httpHandle = await createSidecarHttpServer({
    host: '127.0.0.1',
    port: 0,
    instanceId: 'sc-w2-http',
    profile: 'next',
    startedAt: new Date().toISOString(),
    driverIds: ['agy-acp'],
    service,
    getActivityCounts: () => engine.getActivityCounts(),
    onPeerAsk: (body, ctx) =>
      engine.handleInlinePeerAsk(body, {
        isDraining: () => httpHandle.isDraining(),
        signal: ctx.signal,
      }),
    onDrainShutdown: async () => {},
  });
  engine.setPeerServerEndpoint({ port: httpHandle.port, mcpEntryPath: 'fake', profile: 'next' });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w2-http',
        policy: 'verify_loop',
        title: 'http-peer',
        brief: 'http-peer',
        projectPath: dir,
        maxRuns: 10,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', adapter: 'agy-acp', canAsk: ['adv1', 'adv2'] },
          { id: 'adv1', role: 'advisor', access: 'read', adapter: 'agy-acp' },
          { id: 'adv2', role: 'advisor', access: 'read', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', adapter: 'agy-acp' },
        ],
      },
    })) as { readonly caseId: string; readonly runIds: readonly string[] };
    const parentRunId = started.runIds[0]!;
    for (let i = 0; i < 40 && !engine.getPeerTokenForTest(parentRunId); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const token = engine.getPeerTokenForTest(parentRunId)!;
    assert.ok(token, '父 Run 必须签发轮内 peer-ask 凭据');

    // A. 慢预检（600ms）叠加总 timeoutMs=1000ms：受绝对 askDeadlineAt 封顶（若相加则会 >=1600ms），超时返 PEER_TIMEOUT 且不强杀子 Run（Rework-5 迟到归档）
    // 放大基线以同时拉开预检→截止余量（400ms）、Windows CI 调度抖动余量（450ms）与叠加反例间隔（150ms），不削弱“不叠加预检耗时”契约
    probeDelayMs = 600;
    const t0 = Date.now();
    const slowAsk = postPeerAskRaw(httpHandle.port, {
      parentRunId,
      token,
      to: 'adv1',
      question: 'slow probe check',
      timeoutMs: 1000,
    });
    const slowRes = await slowAsk.response;
    const slowElapsed = Date.now() - t0;
    assert.equal(slowRes.status, 504);
    assert.equal((slowRes.json['error'] as Record<string, unknown>)['code'], ERROR_CODES.DEADLINE_EXCEEDED);
    assert.equal((slowRes.json['error'] as Record<string, unknown>)['reason'], 'PEER_TIMEOUT');
    assert.ok(slowElapsed < 1450, `绝对 askDeadlineAt 严禁把 600ms 预检叠加到 1000ms 等待外，实测 ${slowElapsed}ms`);
    const adv1ChildId = ((slowRes.json['error'] as Record<string, unknown>)['details'] as Record<string, unknown>)[
      'childRunId'
    ] as string;
    assert.ok(adv1ChildId);
    assert.equal(stoppedChildIds.includes(adv1ChildId), false, '单次 PEER_TIMEOUT 严禁强杀迟到子 Run');
    for (let i = 0; i < 30 && !childSettlers.has(adv1ChildId); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    childSettlers.get(adv1ChildId)?.({
      status: 'completed',
      reason: 'end_turn',
      reportText: 'late archived answer',
      endTurnReceived: true,
    });
    for (let i = 0; i < 30 && store.queryRunStatus(adv1ChildId)?.status !== 'completed'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(store.queryRunStatus(adv1ChildId)?.status, 'completed');

    // B. 客户端异常断连（req.destroy 触发 res.once('close') && !res.writableEnded）-> 级联取消在途子 Run
    probeDelayMs = 0;
    const beforeChildCount = childSettlers.size;
    const discAsk = postPeerAskRaw(httpHandle.port, {
      parentRunId,
      token,
      to: 'adv2',
      question: 'disconnect test',
      timeoutMs: 4_000,
    });
    void discAsk.response.catch(() => {});
    for (let i = 0; i < 50 && childSettlers.size <= beforeChildCount; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const adv2ChildId = [...childSettlers.keys()].find((id) => id !== parentRunId && id !== adv1ChildId)!;
    assert.ok(adv2ChildId, 'adv2 子 Run 须已拉起');
    discAsk.req.destroy();
    for (let i = 0; i < 50 && !stoppedChildIds.includes(adv2ChildId); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(stoppedChildIds.includes(adv2ChildId), 'HTTP 断连必须级联取消在途子 Run');
    for (let i = 0; i < 40 && store.queryRunStatus(adv2ChildId)?.status !== 'cancelled'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // C. 预检阻塞中触发停机排空 -> 立即返回 503 draining、httpHandle.close 不挂死且 Hub 计数归零
    hangNextProbe = true;
    const hangAsk = postPeerAskRaw(httpHandle.port, {
      parentRunId,
      token,
      to: 'adv1',
      question: 'shutdown during probe',
      timeoutMs: 4_000,
    });
    for (let i = 0; i < 40 && !releaseHangingProbe; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseHangingProbe, '请求须已进入挂起预检');
    const shutdownStart = Date.now();
    engine.disposeInlinePeerAsks();
    const hangRes = await hangAsk.response;
    assert.equal(hangRes.status, 503);
    assert.equal((hangRes.json['error'] as Record<string, unknown>)['reason'], 'draining');
    await httpHandle.close();
    assert.ok(Date.now() - shutdownStart < 1_000, '停机必须立即排空预检与 HTTP 连接而非挂死');
    const counts = engine.getRuntimeCounts();
    assert.equal(counts.peerGrants, 0);
    assert.equal(counts.peerChildWaiters, 0);
    assert.equal(counts.peerChildToParent, 0);
  } finally {
    const triggerRelease = releaseHangingProbe as (() => void) | null;
    triggerRelease?.();
    childSettlers.forEach((settle) =>
      settle({
        status: 'cancelled',
        reason: 'cleanup',
        stopEvidence: {
          protocolStop: true,
          forced: false,
          killExit: null,
          exitSeen: true,
          closeSeen: true,
          residualRisk: null,
        },
      }),
    );
    engine.disposeInlinePeerAsks();
    await httpHandle.close();
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar HTTP 早退错误响应（403/404/409）统一经 serializeSidecarError 输出规范 retryable 信封', async () => {
  const dir = makeTempDir('ovsr-http-err-env-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const registry = makeRegistry([]);
  const engine = new CaseEngine({
    instanceId: 'sc-err-env',
    runsDir: path.join(dir, 'runs'),
    store,
    signals,
    drivers: registry,
  });
  let fakeBusy = false;
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    runsDir: path.join(dir, 'runs'),
  });
  const httpHandle = await createSidecarHttpServer({
    host: '127.0.0.1',
    port: 0,
    instanceId: 'sc-err-env',
    profile: 'next',
    startedAt: new Date().toISOString(),
    driverIds: [],
    service,
    getActivityCounts: () =>
      fakeBusy
        ? { activeRuns: 1, activeCases: 1, waitingCases: 0, inFlightTasks: 0 }
        : engine.getActivityCounts(),
    onDrainShutdown: async () => {},
  });

  const sendRaw = (
    method: string,
    urlPath: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: httpHandle.port,
          path: urlPath,
          method,
          headers: { host: `127.0.0.1:${httpHandle.port}`, ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            });
          });
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });

  try {
    const assertEnvelope = (json: Record<string, unknown>) => {
      assert.equal(json['ok'], false);
      assert.equal(json['instanceId'], 'sc-err-env');
      assert.equal(json['profile'], 'next');
      assert.equal(typeof json['ipcMajor'], 'number');
    };

    const r403 = await sendRaw('GET', '/v1/health', { origin: 'http://evil.local' });
    assert.equal(r403.status, 403);
    assertEnvelope(r403.json);
    assert.deepEqual(r403.json['error'], {
      code: ERROR_CODES.INVALID_INPUT,
      message: '拒绝携带 Origin 头的请求。',
      retryable: false,
    });

    const r409Inst = await sendRaw('GET', '/v1/health', {
      [INSTANCE_ID_HEADER]: 'sc-other',
    });
    assert.equal(r409Inst.status, 409);
    assertEnvelope(r409Inst.json);
    const err409Inst = r409Inst.json['error'] as Record<string, unknown>;
    assert.equal(err409Inst['code'], ERROR_CODES.INSTANCE_MISMATCH);
    assert.equal(err409Inst['retryable'], false);

    const r409Profile = await sendRaw('GET', '/v1/health', {
      [PROFILE_HEADER]: 'release',
    });
    assert.equal(r409Profile.status, 409);
    assertEnvelope(r409Profile.json);
    const err409Profile = r409Profile.json['error'] as Record<string, unknown>;
    assert.equal(err409Profile['code'], ERROR_CODES.INSTANCE_MISMATCH);
    assert.equal(err409Profile['retryable'], false);

    const r409Reload = await sendRaw(
      'POST',
      '/v1/admin/reload',
      { 'content-type': 'application/json' },
      JSON.stringify({ ifInstanceId: 'sc-wrong' }),
    );
    assert.equal(r409Reload.status, 409);
    assertEnvelope(r409Reload.json);
    const err409Reload = r409Reload.json['error'] as Record<string, unknown>;
    assert.equal(err409Reload['code'], ERROR_CODES.INSTANCE_MISMATCH);
    assert.equal(err409Reload['retryable'], false);

    fakeBusy = true;
    const r409Busy = await sendRaw(
      'POST',
      '/v1/admin/reload',
      { 'content-type': 'application/json' },
      JSON.stringify({ ifInstanceId: 'sc-err-env' }),
    );
    assert.equal(r409Busy.status, 409);
    assertEnvelope(r409Busy.json);
    const err409Busy = r409Busy.json['error'] as Record<string, unknown>;
    assert.equal(err409Busy['code'], ERROR_CODES.BUSY);
    assert.equal(err409Busy['reason'], 'sidecar_busy');
    assert.equal(err409Busy['retryable'], false);
    fakeBusy = false;

    const r202Drain = await sendRaw(
      'POST',
      '/v1/admin/reload',
      { 'content-type': 'application/json' },
      JSON.stringify({ ifInstanceId: 'sc-err-env' }),
    );
    assert.equal(r202Drain.status, 202);

    const r409Draining = await sendRaw(
      'POST',
      '/v1/admin/reload',
      { 'content-type': 'application/json' },
      JSON.stringify({ ifInstanceId: 'sc-err-env' }),
    );
    assert.equal(r409Draining.status, 409);
    assertEnvelope(r409Draining.json);
    const err409Draining = r409Draining.json['error'] as Record<string, unknown>;
    assert.equal(err409Draining['code'], ERROR_CODES.BUSY);
    assert.equal(err409Draining['reason'], 'already_draining');
    assert.equal(err409Draining['retryable'], false);

    const r404 = await sendRaw('GET', '/v1/no-such-route');
    assert.equal(r404.status, 404);
    assertEnvelope(r404.json);
    const err404 = r404.json['error'] as Record<string, unknown>;
    assert.equal(err404['code'], ERROR_CODES.NOT_FOUND);
    assert.equal(err404['retryable'], false);
  } finally {
    await httpHandle.close();
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
