// tests/integration/debt-audit-r1-consult-salon.test.ts — R1 盲审 P1#1/#2/#3 盲咨恢复、非盲求助时序与圆桌连续性端到端回归（V6 open/step 迁移）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  DriverPort,
  DriverRegistryPort,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
): DriverRegistryPort {
  const adapter: DriverPort = {
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    async start(ctx) {
      return await startFn(ctx);
    },
  };
  return {
    hasAdapter: () => true,
    getAdapter: () => adapter,
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: {
        adapter: id as 'agy-acp',
        role: 'acp',
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
        memoryIsolation: 'none',
        defaultMemoryScope: null,
      },
    }),
    disposeAll: async () => {},
  };
}

test('R1-P1#1：盲咨首轮公开后定向 continue 建普通帖并支持 ask_human 恢复；普通咨询 blind=true 走盲咨 consult_gathered', async () => {
  const dir = makeTempDir('ovsr-r1-p1-1-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let c1Count = 0;
  let blindCaseId = '';

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async () => {
        if (rd.caseId === blindCaseId && rd.memberId === 'c1') {
          c1Count += 1;
          if (c1Count === 2) {
            return {
              status: 'completed',
              reportText: '需要人类澄清\n```ovsr-action\n{"action":"ask_human","question":"选 A 还是 B？"}\n```',
            };
          }
        }
        return {
          status: 'completed',
          reportText: '会诊答复完成\n```ovsr-action\n{"action":"complete"}\n```',
        };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const runsDir = path.join(dir, 'runs');
  const engine = new CaseEngine({ instanceId: 'sc-p11', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    // 1) 盲咨首轮齐卷公开 -> 定向 continue 到 c1 -> 创建 independentReview:false 征询帖并推进 currentQ
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-bc-1',
        projectPath: dir,
        brief: 'blind brief',
        blind: true,
        maxRuns: 10,
        members: [
          { id: 'c1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', inlinePeer: false },
          { id: 'c2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', inlinePeer: false },
        ],
      },
    })) as { caseId: string };
    blindCaseId = started.caseId;
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'consult_gathered');

    const resCont = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-bc-cont',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        targetMembers: ['c1'],
        message: '定向追问 c1',
      },
    })) as { plan: { kind: string; launchKind?: string } };
    assert.equal(resCont.plan.kind, 'launch');
    assert.equal(resCont.plan.launchKind, 'continue');
    const detailAfterCont = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 50 })!;
    const contSolicit = detailAfterCont.posts.find((p) => p.id === detailAfterCont.currentQ)!;
    assert.equal(contSolicit.payload['independentReview'], false, '盲咨公开后的定向 continue 绝不可创建盲审征询帖');

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const stAsk = store.queryCaseStatus(started.caseId)!;
    assert.equal(stAsk.exit?.reason, 'ask_human');

    // 人类答复（省略 next）必须直接路由给 c1，绝不误报 ruling_direction_required
    const resAnswer = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-bc-ans',
        caseId: started.caseId,
        expectedRevision: stAsk.revision,
        message: '选 A',
      },
    })) as { plan: { kind: string; launchKind?: string; targetMembers?: string[] } };
    assert.equal(resAnswer.plan.kind, 'launch');
    assert.equal(resAnswer.plan.launchKind, 'answer_human');
    assert.deepEqual(resAnswer.plan.targetMembers, ['c1']);
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(started.caseId)!.exit?.reason, 'consult_gathered');

    // 2) 非盲普通咨询显式 blind=true -> 派发 stage='consult' 盲咨，普通答卷正常落 consult_gathered（非 review_unverified）
    const startedOpen = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-oc-1',
        projectPath: dir,
        brief: 'open brief',
        blind: false,
        maxRuns: 8,
        members: [
          { id: 'c1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', inlinePeer: false },
          { id: 'c2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', inlinePeer: false },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(startedOpen.caseId)?.state === 'waiting');
    const stOpen = store.queryCaseStatus(startedOpen.caseId)!;
    const resBlind = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-oc-rev',
        caseId: startedOpen.caseId,
        expectedRevision: stOpen.revision,
        blind: true,
        message: '独立盲审复核',
      },
    })) as { plan: { kind: string; stage?: string } };
    assert.equal(resBlind.plan.kind, 'launch');
    assert.equal(resBlind.plan.stage, 'consult');
    await waitUntil(() => store.queryCaseStatus(startedOpen.caseId)?.state === 'waiting');
    const stBlindDone = store.queryCaseStatus(startedOpen.caseId)!;
    assert.equal(stBlindDone.exit?.exitClass, 'converged');
    assert.equal(stBlindDone.exit?.reason, 'consult_gathered');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1-P1#2：非盲 consult 顾问 ask_human 在任意完成顺序下均产出一致锚点与 answer_human 路由', async () => {
  const runAskHumanOrder = async (advFinishesFirst: boolean): Promise<readonly string[]> => {
    const dir = makeTempDir(`ovsr-r1-p1-2-ask-${advFinishesFirst ? 'a' : 'b'}-`);
    const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let advAskDone = false;
    let c2Done = false;

    const drivers = makeFakeDrivers((ctx) => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        wait: async (): Promise<DriverRunOutcomePort> => {
          if (rd.memberId === 'c1') {
            return {
              status: 'completed',
              reportText: '问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"确认方案"}\n```',
            };
          }
          if (rd.memberId === 'adv' && tc.via === 'ask_reply') {
            if (!advFinishesFirst) await secondGate;
            advAskDone = true;
            return {
              status: 'completed',
              reportText: '需人工裁决\n```ovsr-action\n{"action":"ask_human","question":"是否批准？"}\n```',
            };
          }
          if (rd.memberId === 'c2') {
            if (advFinishesFirst) await secondGate;
            c2Done = true;
            return {
              status: 'completed',
              reportText: 'c2 意见\n```ovsr-action\n{"action":"complete"}\n```',
            };
          }
          return { status: 'completed', reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```' };
        },
        stop: async () => CLEAN_STOP_EVIDENCE,
        dispose: async () => {},
      };
    });
    const runsDir = path.join(dir, 'runs');
    const engine = new CaseEngine({ instanceId: 'sc-p12a', store, drivers, signals, runsDir });
    const service = new SidecarService({ engine, store, drivers, runsDir });

    try {
      const started = (await service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: 'req-order-ask',
          projectPath: dir,
          brief: 'brief',
          blind: false,
          maxRuns: 8,
          members: [
            { id: 'c1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'], inlinePeer: false },
            { id: 'c2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp', inlinePeer: false },
            { id: 'adv', role: 'advisor', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
          ],
        },
      })) as { caseId: string };
      if (advFinishesFirst) {
        await waitUntil(() => advAskDone);
        await new Promise((r) => setTimeout(r, 40));
        releaseSecond();
      } else {
        await waitUntil(() => c2Done);
        await new Promise((r) => setTimeout(r, 40));
        releaseSecond();
      }
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
      const st = store.queryCaseStatus(started.caseId)!;
      assert.equal(st.exit?.exitClass, 'needs_ruling');
      assert.equal(st.exit?.reason, 'ask_human');
      assert.deepEqual(st.exit?.anchor?.askerMemberIds, ['adv']);
      assert.ok((st.exit?.anchor?.questionPostIds?.length ?? 0) >= 1);

      const resumed = (await service.handleCall({
        op: 'case',
        input: {
          action: 'step',
          requestId: 'req-order-ask-reply',
          caseId: started.caseId,
          expectedRevision: st.revision,
          message: '批准执行',
        },
      })) as { plan: { kind: string; launchKind?: string; targetMembers: string[] } };
      assert.equal(resumed.plan.kind, 'launch');
      assert.equal(resumed.plan.launchKind, 'answer_human');
      return resumed.plan.targetMembers;
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  assert.deepEqual(await runAskHumanOrder(true), ['adv'], '顾问先完成时人工答复必须派发给 adv');
  assert.deepEqual(await runAskHumanOrder(false), ['adv'], 'c2 先完成时人工答复必须派发给 adv');
});

test('R1-P1#3：圆桌盲审首轮与中段失败恢复原 Q 补缺卷，齐卷后正常切入新一轮公开轮', async () => {
  const dir = makeTempDir('ovsr-r1-p1-3-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let failNextP2 = true;
  let seqCaseId = '';
  const seqPublicTurns: string[] = [];

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { stage?: string };
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (tc.stage === 'salon_blind' && rd.memberId === 'p2' && failNextP2) {
          failNextP2 = false;
          return { status: 'failed', reason: 'driver_err', summary: 'boom' };
        }
        if (rd.caseId === seqCaseId && tc.stage === 'salon_turn') {
          seqPublicTurns.push(rd.memberId);
          if (rd.memberId === 'p2') {
            return {
              status: 'completed',
              reportText: 'p2 暂停确认\n```ovsr-action\n{"action":"ask_human","question":"继续？"}\n```',
            };
          }
        }
        return {
          status: 'completed',
          reportText: '完成\n```ovsr-action\n{"action":"complete"}\n```',
        };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const runsDir = path.join(dir, 'runs');
  const engine = new CaseEngine({ instanceId: 'sc-p13', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    // 1) blind round_robin 首轮部分失败 -> 显式 continue 亦原 Q 补缺卷 salon_blind
    const bp = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-sb-bp',
        projectPath: dir,
        policy: 'round_robin',
        blind: true,
        brief: 'brief',
        maxRuns: 8,
        members: [
          { id: 'p1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(bp.caseId)?.state === 'waiting');
    const bpSt = store.queryCaseStatus(bp.caseId)!;
    const bpRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sb-bp-cont',
        caseId: bp.caseId,
        expectedRevision: bpSt.revision,
        next: 'continue',
      },
    })) as { plan: { kind: string; launchKind?: string; stage?: string } };
    assert.equal(bpRes.plan.kind, 'launch');
    assert.equal(bpRes.plan.launchKind, 'reuse_blind_solicit');
    assert.equal(bpRes.plan.stage, 'salon_blind');
    await waitUntil(() => store.queryCaseStatus(bp.caseId)?.state === 'waiting');

    // 2) 非盲顺序圆桌：中段转盲审部分失败后默认恢复补跑 salon_blind，齐卷后正常切入公开轮
    const seq = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-sb-seq',
        projectPath: dir,
        policy: 'round_robin',
        blind: false,
        brief: 'brief',
        maxRuns: 12,
        members: [
          { id: 'p1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    seqCaseId = seq.caseId;
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    assert.deepEqual(seqPublicTurns, ['p1', 'p2']);

    // 中段转盲审并模拟 p2 失败 -> 默认恢复必须补跑隔离 salon_blind（绝不直接进入公开轮）
    failNextP2 = true;
    const stMid = store.queryCaseStatus(seq.caseId)!;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sb-mid-blind',
        caseId: seq.caseId,
        expectedRevision: stMid.revision,
        blind: true,
      },
    });
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    const stMidFail = store.queryCaseStatus(seq.caseId)!;
    const resMidRetry = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sb-mid-retry',
        caseId: seq.caseId,
        expectedRevision: stMidFail.revision,
      },
    })) as { plan: { kind: string; launchKind?: string; stage?: string } };
    assert.equal(resMidRetry.plan.kind, 'launch');
    assert.equal(resMidRetry.plan.launchKind, 'reuse_blind_solicit');
    assert.equal(resMidRetry.plan.stage, 'salon_blind');
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    assert.deepEqual(seqPublicTurns, ['p1', 'p2', 'p1', 'p2']);
    assert.equal(store.queryCaseStatus(seq.caseId)?.exit?.reason, 'ask_human');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-P1：盲咨一席 ask_human 另一席 failed 时保持 fault/partial_failure，默认恢复原 Q1 补跑而非卡死', async () => {
  const dir = makeTempDir('ovsr-r4-blind-pf-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let round = 1;
  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (round === 1 && rd.memberId === 'c1') {
          return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_human","question":"盲咨提问"}\n```' };
        }
        if (round === 1 && rd.memberId === 'c2') {
          return { status: 'failed', reason: 'driver_err', summary: 'boom' };
        }
        return { status: 'completed', reportText: '```ovsr-action\n{"action":"complete"}\n```' };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const runsDir = path.join(dir, 'runs');
  const engine = new CaseEngine({ instanceId: 'sc-r4', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });
  try {
    const bc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-r4-start',
        projectPath: dir,
        brief: 'brief',
        blind: true,
        maxRuns: 8,
        members: [
          { id: 'c1', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
          { id: 'c2', role: 'peer', access: 'read', profile: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string; solicitPostId: number };
    await waitUntil(() => store.queryCaseStatus(bc.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(bc.caseId)!;
    assert.equal(st.exit?.exitClass, 'fault');
    assert.equal(st.exit?.reason, 'partial_failure');
    round = 2;
    const res = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-r4-retry',
        caseId: bc.caseId,
        expectedRevision: st.revision,
      },
    })) as { plan: { kind: string; launchKind?: string; stage?: string; reuseSolicitPostId?: number; targetMembers: string[] } };
    assert.equal(res.plan.kind, 'launch');
    assert.equal(res.plan.launchKind, 'reuse_blind_solicit');
    assert.equal(res.plan.stage, 'consult');
    assert.equal(res.plan.reuseSolicitPostId, bc.solicitPostId);
    assert.deepEqual(res.plan.targetMembers, ['c2']);
    await waitUntil(() => store.queryCaseStatus(bc.caseId)?.state === 'waiting');
    // 原 Q1 补跑保留 c1 既有的 ask_human 答卷，c2 补齐后齐卷收敛为 ask_human 裁决
    assert.equal(store.queryCaseStatus(bc.caseId)?.exit?.reason, 'ask_human');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
