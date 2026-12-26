// tests/integration/debt-audit-r1-consult-salon.test.ts — R1 盲审 P1#1/#2/#3 盲咨恢复、非盲求助时序与圆桌连续性端到端回归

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
import { CaseEngine } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string) {
  return {
    cwd: dir,
    checkoutRoot: dir,
    checkoutKey: `dir:${dir.toLowerCase()}`,
    repoKey: `dir:${dir.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  };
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
  resolveCaps?: DriverRegistryPort['resolveEffectiveCapabilities'],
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
    disposeAll: async () => {},
    ...(resolveCaps ? { resolveEffectiveCapabilities: resolveCaps } : {}),
  };
}

test('R1-P1#1：盲咨首轮公开后定向 continue 建普通帖并支持 ask_human 恢复；普通咨询 next=review 走盲咨 consult_gathered', async () => {
  const dir = makeTempDir('ovsr-r1-p1-1-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let c1Count = 0;

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async () => {
        if (rd.caseId === 'case-bc-1' && rd.memberId === 'c1') {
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
  const engine = new CaseEngine({ instanceId: 'sc-p11', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    // 1) 盲咨首轮齐卷公开 -> 定向 continue 到 c1 -> 创建 independentReview:false 征询帖并推进 currentQ
    const started = engine.startMultiMemberCase({
      requestId: 'req-bc-1',
      caseId: 'case-bc-1',
      instanceId: 'sc-p11',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'consult',
        title: 'blind consult post-publish continue',
        brief: 'blind brief',
        maxRuns: 10,
        independentReview: true,
        peerMode: 'end_turn',
        members: [
          { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'consult_gathered');

    const resCont = engine.resumeCase({
      requestId: 'req-bc-cont',
      caseId: started.caseId,
      expectedRevision: st1.revision,
      next: 'continue',
      targetMembers: ['c1'],
      message: '定向追问 c1',
    });
    assert.equal(resCont.plan.kind, 'continue');
    const detailAfterCont = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 50 })!;
    const contSolicit = detailAfterCont.posts.find((p) => p.id === detailAfterCont.currentQ)!;
    assert.equal(contSolicit.payload['independentReview'], false, '盲咨公开后的定向 continue 绝不可创建盲审征询帖');

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const stAsk = store.queryCaseStatus(started.caseId)!;
    assert.equal(stAsk.exit?.reason, 'ask_human');

    // 人类答复（省略 next）必须直接路由给 c1，绝不误报 ruling_direction_required
    const resAnswer = engine.resumeCase({
      requestId: 'req-bc-ans',
      caseId: started.caseId,
      expectedRevision: stAsk.revision,
      message: '选 A',
    });
    assert.equal(resAnswer.plan.kind, 'answer_human');
    assert.deepEqual(resAnswer.plan.targetMembers, ['c1']);
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(started.caseId)!.exit?.reason, 'consult_gathered');

    // 2) 非盲普通咨询显式 next='review' -> 派发 stage='consult' 盲咨，普通答卷正常落 consult_gathered（非 review_unverified）
    const startedOpen = engine.startMultiMemberCase({
      requestId: 'req-oc-1',
      caseId: 'case-oc-1',
      instanceId: 'sc-p11',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'consult',
        title: 'open consult explicit review',
        brief: 'open brief',
        maxRuns: 8,
        independentReview: false,
        peerMode: 'end_turn',
        members: [
          { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(startedOpen.caseId)?.state === 'waiting');
    const stOpen = store.queryCaseStatus(startedOpen.caseId)!;
    const resBlind = engine.resumeCase({
      requestId: 'req-oc-rev',
      caseId: startedOpen.caseId,
      expectedRevision: stOpen.revision,
      next: 'review',
      message: '独立盲审复核',
    });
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

test('R1-P1#2：非盲 consult 顾问 ask_human 与交棒预检失败在任意完成顺序下均产出一致锚点与收敛状态', async () => {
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
    const engine = new CaseEngine({ instanceId: 'sc-p12a', store, drivers, signals, runsDir: path.join(dir, 'runs') });

    try {
      const started = engine.startMultiMemberCase({
        requestId: 'req-order-ask',
        caseId: 'case-order-ask',
        instanceId: 'sc-p12a',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        planInput: {
          template: 'consult',
          title: 'consult order invariance ask_human',
          brief: 'brief',
          maxRuns: 8,
          independentReview: false,
          peerMode: 'end_turn',
          members: [
            { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
            { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
            { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          ],
        },
      });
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

      const resumed = engine.resumeCase({
        requestId: 'req-order-ask-reply',
        caseId: started.caseId,
        expectedRevision: st.revision,
        message: '批准执行',
      });
      assert.equal(resumed.plan.kind, 'answer_human');
      return resumed.plan.targetMembers;
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  assert.deepEqual(await runAskHumanOrder(true), ['adv'], '顾问先完成时人工答复必须派发给 adv');
  assert.deepEqual(await runAskHumanOrder(false), ['adv'], 'c2 先完成时人工答复必须派发给 adv');

  // 交棒能力预检失败在有/无在途兄弟两种完成顺序下均落 fault / capability_unsupported 且无齐卷广播
  const runHandoverOrder = async (c1FinishesFirst: boolean) => {
    const dir = makeTempDir(`ovsr-r1-p1-2-ho-${c1FinishesFirst ? 'a' : 'b'}-`);
    const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let firstDone = false;

    const drivers = makeFakeDrivers(
      (ctx) => {
        const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
        return {
          runId: ctx.runId,
          capabilities: { stop: 'process' },
          endTurnReceived: false,
          wait: async () => {
            if (rd.memberId === 'c1') {
              if (!c1FinishesFirst) await secondGate;
              firstDone = true;
              return {
                status: 'completed',
                reportText: '交棒给 adv\n```ovsr-action\n{"action":"handover","to":"adv","nextStep":"处理图片"}\n```',
              };
            }
            if (c1FinishesFirst) await secondGate;
            firstDone = true;
            return {
              status: 'completed',
              reportText: 'c2 正常意见\n```ovsr-action\n{"action":"complete"}\n```',
            };
          },
          stop: async () => CLEAN_STOP_EVIDENCE,
          dispose: async () => {},
        };
      },
      (adapterId, opts) => {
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
    );
    const engine = new CaseEngine({ instanceId: 'sc-p12b', store, drivers, signals, runsDir: path.join(dir, 'runs') });

    try {
      const imgPath = path.join(dir, 'img.png');
      fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const started = engine.startMultiMemberCase({
        requestId: 'req-order-ho',
        caseId: 'case-order-ho',
        instanceId: 'sc-p12b',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        planInput: {
          template: 'consult',
          title: 'consult order invariance handover',
          brief: 'brief',
          maxRuns: 8,
          independentReview: false,
          peerMode: 'end_turn',
          imagePaths: [imgPath],
          members: [
            { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canHandover: ['adv'] },
            { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
            { id: 'adv', role: 'advisor', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
          ],
        },
      });
      await waitUntil(() => firstDone);
      await new Promise((r) => setTimeout(r, 40));
      releaseSecond();
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
      const st = store.queryCaseStatus(started.caseId)!;
      const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 50 })!;
      const gathers = detail.posts.filter((p) => p.kind === 'gather' && p.payload['kind'] === 'gather');
      return { exitClass: st.exit?.exitClass, reason: st.exit?.reason, gatherCount: gathers.length };
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  assert.deepEqual(await runHandoverOrder(true), { exitClass: 'fault', reason: 'capability_unsupported', gatherCount: 0 });
  assert.deepEqual(await runHandoverOrder(false), { exitClass: 'fault', reason: 'capability_unsupported', gatherCount: 0 });
});

test('R1-P1#3：圆桌盲审首轮/中段失败恢复重开隔离盲写，且 p1 交棒顾问后顺延至 p2（绝不折返 p1）', async () => {
  const dir = makeTempDir('ovsr-r1-p1-3-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let failNextP2 = true;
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
        if (rd.caseId === 'case-sb-seq' && tc.stage === 'salon_turn') {
          seqPublicTurns.push(rd.memberId);
          if (rd.memberId === 'p1' && seqPublicTurns.length === 1) {
            return {
              status: 'completed',
              reportText: '请顾问发言\n```ovsr-action\n{"action":"handover","to":"adv","nextStep":"补充意见"}\n```',
            };
          }
          if (rd.memberId === 'adv') {
            return {
              status: 'completed',
              reportText: '顾问补充完毕\n```ovsr-action\n{"action":"complete"}\n```',
            };
          }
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
  const engine = new CaseEngine({ instanceId: 'sc-p13', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    // 1) blind_parallel 首轮部分失败 -> 显式 continue 亦重开隔离 salon_blind 征询
    const bp = engine.startMultiMemberCase({
      requestId: 'req-sb-bp',
      caseId: 'case-sb-bp',
      instanceId: 'sc-p13',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'salon',
        title: 'blind parallel retry',
        brief: 'brief',
        maxRuns: 8,
        startMode: 'blind_parallel',
        peerMode: 'end_turn',
        members: [
          { id: 'p1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(bp.caseId)?.state === 'waiting');
    const bpSt = store.queryCaseStatus(bp.caseId)!;
    const bpRes = engine.resumeCase({
      requestId: 'req-sb-bp-cont',
      caseId: bp.caseId,
      expectedRevision: bpSt.revision,
      next: 'continue',
    });
    assert.equal(bpRes.plan.kind, 'review');
    assert.equal(bpRes.plan.stage, 'salon_blind');
    await waitUntil(() => store.queryCaseStatus(bp.caseId)?.state === 'waiting');

    // 2) sequential 圆桌：p1 -> handover adv -> p2（绝非 p1 -> adv -> p1），再中段转盲审部分失败后默认恢复重开 salon_blind
    const seq = engine.startMultiMemberCase({
      requestId: 'req-sb-seq',
      caseId: 'case-sb-seq',
      instanceId: 'sc-p13',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'salon',
        title: 'seq salon handover and mid-blind retry',
        brief: 'brief',
        maxRuns: 12,
        startMode: 'sequential',
        peerMode: 'end_turn',
        members: [
          { id: 'p1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canHandover: ['adv'] },
          { id: 'p2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    assert.deepEqual(seqPublicTurns, ['p1', 'adv', 'p2'], 'p1 交棒顾问后正确顺序必须为 p1 -> adv -> p2');

    // 中段转盲审并模拟 p2 失败 -> 默认恢复必须重开隔离 salon_blind（绝不直接进入公开轮）
    failNextP2 = true;
    const stMid = store.queryCaseStatus(seq.caseId)!;
    engine.resumeCase({
      requestId: 'req-sb-mid-blind',
      caseId: seq.caseId,
      expectedRevision: stMid.revision,
      next: 'review',
    });
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    const stMidFail = store.queryCaseStatus(seq.caseId)!;
    const resMidRetry = engine.resumeCase({
      requestId: 'req-sb-mid-retry',
      caseId: seq.caseId,
      expectedRevision: stMidFail.revision,
    });
    assert.equal(resMidRetry.plan.kind, 'review');
    assert.equal(resMidRetry.plan.stage, 'salon_blind');
    await waitUntil(() => store.queryCaseStatus(seq.caseId)?.state === 'waiting');
    // 复审盲写齐卷广播后直接切入新一轮公开轮（p1 -> p2，p2 触发 ask_human 暂停），证明历史失败盲卷绝不劫持后续公开轮
    assert.deepEqual(seqPublicTurns, ['p1', 'adv', 'p2', 'p1', 'p2']);
    assert.equal(store.queryCaseStatus(seq.caseId)?.exit?.reason, 'ask_human');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-P1：盲咨一席 ask_human 另一席 failed 时保持 fault/partial_failure，默认恢复重开盲咨而非卡死', async () => {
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
  const engine = new CaseEngine({ instanceId: 'sc-r4', store, drivers, signals, runsDir: path.join(dir, 'runs') });
  try {
    const bc = engine.startMultiMemberCase({
      requestId: 'req-r4-start',
      caseId: 'case-r4',
      instanceId: 'sc-r4',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'consult',
        title: 'blind ask_human + failed',
        brief: 'brief',
        maxRuns: 8,
        independentReview: true,
        peerMode: 'end_turn',
        members: [
          { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(bc.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(bc.caseId)!;
    assert.equal(st.exit?.exitClass, 'fault');
    assert.equal(st.exit?.reason, 'partial_failure');
    round = 2;
    const res = engine.resumeCase({ requestId: 'req-r4-retry', caseId: bc.caseId, expectedRevision: st.revision });
    assert.equal(res.plan.kind, 'review');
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
