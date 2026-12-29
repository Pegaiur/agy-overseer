// tests/integration/debt-audit-r2-regressions.test.ts — R2 盲审 5 项 P1 缺陷端到端复现与回归守护

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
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
): DriverRegistryPort {
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt'): DriverPort => ({
    id,
    capabilities: { stop: id === 'codex-gpt' ? 'external' : 'process' },
    async start(ctx) {
      return await startFn(ctx);
    },
  });
  const agy = makeAdapter('agy-acp');
  const codex = makeAdapter('codex-gpt');
  return {
    hasAdapter: () => true,
    getAdapter: (id) => (id === 'codex-gpt' ? codex : agy),
    disposeAll: async () => {},
  };
}

test('R2-P1#1：盲咨公开后定向续谈顾问求助，无论顾问先完成还是最后完成，均锚定原 Q 且默认恢复派给顾问', async () => {
  const runCase = async (advFinishesLast: boolean) => {
    const dir = makeTempDir(`ovsr-r2-p1-${advFinishesLast ? 'last' : 'first'}-`);
    const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));
    let phase = 1;
    let releaseSecond!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let firstDone = false;

    const drivers = makeFakeDrivers((ctx) => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        wait: async (): Promise<DriverRunOutcomePort> => {
          if (phase === 1) {
            return { status: 'completed', reportText: '首轮盲咨\n```ovsr-action\n{"action":"complete"}\n```' };
          }
          if (rd.memberId === 'c1') {
            return {
              status: 'completed',
              reportText: '问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"确认"}\n```',
            };
          }
          if (rd.memberId === 'adv' && tc.via === 'ask_reply') {
            if (advFinishesLast) await gate;
            firstDone = true;
            return {
              status: 'completed',
              reportText: '请人工裁决\n```ovsr-action\n{"action":"ask_human","question":"怎么选？"}\n```',
            };
          }
          if (rd.memberId === 'c2') {
            if (!advFinishesLast) await gate;
            firstDone = true;
            return { status: 'completed', reportText: 'c2 续谈完成\n```ovsr-action\n{"action":"complete"}\n```' };
          }
          return { status: 'completed', reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```' };
        },
        stop: async () => CLEAN_STOP_EVIDENCE,
        dispose: async () => {},
      };
    });
    const engine = new CaseEngine({ instanceId: 'sc-r21', store, drivers, signals, runsDir: path.join(dir, 'runs') });

    try {
      const started = engine.startMultiMemberCase({
        requestId: 'req-r21-start',
        caseId: 'case-r21',
        instanceId: 'sc-r21',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        planInput: {
          template: 'consult',
          title: 'r2 p1-1',
          brief: 'brief',
          maxRuns: 12,
          independentReview: true,
          peerMode: 'end_turn',
          members: [
            { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
            { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
            { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          ],
        },
      });
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
      const st1 = store.queryCaseStatus(started.caseId)!;
      phase = 2;
      engine.resumeCase({
        requestId: 'req-r21-cont',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        targetMembers: ['c1', 'c2'],
        message: '续谈核实',
      });
      const contQ = store.queryCaseStatus(started.caseId)!.currentQ;
      await waitUntil(() => firstDone);
      await new Promise((r) => setTimeout(r, 40));
      releaseSecond();
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

      const stAsk = store.queryCaseStatus(started.caseId)!;
      assert.equal(stAsk.exit?.reason, 'ask_human');
      assert.equal(stAsk.exit?.anchor?.solicitPostId, contQ, '锚点必须绑定当前非盲征询 Q');
      assert.equal(stAsk.exit?.anchor?.broadcastPostId, undefined, '绝不可将临时 ask_gather 绑定为退出广播锚点');
      assert.deepEqual(stAsk.exit?.anchor?.askerMemberIds, ['adv']);

      const res = engine.resumeCase({
        requestId: 'req-r21-ans',
        caseId: started.caseId,
        expectedRevision: stAsk.revision,
        message: '批准',
      });
      assert.equal(res.plan.kind, 'answer_human');
      assert.deepEqual(res.plan.targetMembers, ['adv']);
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  await runCase(false);
  await runCase(true);
});

test('R2-P1#2：非盲咨询双路并行求助（c1->a1、c2->a2）双双 ask_human，交换完成顺序均合并两位提问者并强制多人裁决', async () => {
  const runParallel = async (a1First: boolean) => {
    const dir = makeTempDir(`ovsr-r2-p2-${a1First ? 'a1' : 'a2'}-`);
    const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));
    let releaseSecond!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let firstDone = false;

    const drivers = makeFakeDrivers((ctx) => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        wait: async (): Promise<DriverRunOutcomePort> => {
          if (rd.memberId === 'c1') {
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_peer","to":["a1"],"question":"q1"}\n```' };
          }
          if (rd.memberId === 'c2') {
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_peer","to":["a2"],"question":"q2"}\n```' };
          }
          if (rd.memberId === 'a1' && tc.via === 'ask_reply') {
            if (!a1First) await gate;
            firstDone = true;
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_human","question":"a1问人类"}\n```' };
          }
          if (rd.memberId === 'a2' && tc.via === 'ask_reply') {
            if (a1First) await gate;
            firstDone = true;
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_human","question":"a2问人类"}\n```' };
          }
          return { status: 'completed', reportText: '初轮完成\n```ovsr-action\n{"action":"complete"}\n```' };
        },
        stop: async () => CLEAN_STOP_EVIDENCE,
        dispose: async () => {},
      };
    });
    const engine = new CaseEngine({ instanceId: 'sc-r22', store, drivers, signals, runsDir: path.join(dir, 'runs') });

    try {
      const started = engine.startMultiMemberCase({
        requestId: 'req-r22-start',
        caseId: 'case-r22',
        instanceId: 'sc-r22',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        planInput: {
          template: 'consult',
          title: 'r2 p1-2 parallel ask_human',
          brief: 'brief',
          maxRuns: 10,
          independentReview: false,
          peerMode: 'end_turn',
          members: [
            { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['a1'] },
            { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['a2'] },
            { id: 'a1', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
            { id: 'a2', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          ],
        },
      });
      await waitUntil(() => firstDone);
      await new Promise((r) => setTimeout(r, 40));
      releaseSecond();
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

      const st = store.queryCaseStatus(started.caseId)!;
      assert.equal(st.exit?.reason, 'ask_human');
      assert.deepEqual([...(st.exit?.anchor?.askerMemberIds ?? [])].sort(), ['a1', 'a2']);
      assert.equal(st.exit?.anchor?.questionPostIds?.length, 2, '两张人工问题帖必须完整合并');

      assert.throws(
        () =>
          engine.resumeCase({
            requestId: 'req-r22-ambig',
            caseId: started.caseId,
            expectedRevision: st.revision,
            message: '不指定 next 必须拦截',
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'ruling_direction_required',
      );
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  await runParallel(true);
  await runParallel(false);
});

test('R2-P1#3：review_loop 自动返工作者单独 ask_human 与盲写公开后圆桌顾问 ask_human 均正常默认恢复且不降写权', async () => {
  const dir = makeTempDir('ovsr-r2-p3-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { stage?: string };
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (rd.caseId === 'case-r23-rl') {
          if (tc.stage === 'implement') {
            return { status: 'completed', reportText: 'I1 完成\n```ovsr-action\n{"action":"complete"}\n```' };
          }
          if (tc.stage === 'review') {
            return {
              status: 'completed',
              reportText: '退回返工\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
            };
          }
          if (tc.stage === 'rework') {
            return {
              status: 'completed',
              reportText: '请确认返工方案\n```ovsr-action\n{"action":"ask_human","question":"改 A 还是 B？"}\n```',
            };
          }
        }
        if (rd.caseId === 'case-r23-salon') {
          if (tc.stage === 'salon_blind') {
            return { status: 'completed', reportText: '盲写完毕\n```ovsr-action\n{"action":"complete"}\n```' };
          }
          if (tc.stage === 'salon_turn' && rd.memberId === 'p1') {
            return {
              status: 'completed',
              reportText: '交棒顾问\n```ovsr-action\n{"action":"handover","to":"adv","nextStep":"核实"}\n```',
            };
          }
          if (tc.stage === 'salon_turn' && rd.memberId === 'adv') {
            return {
              status: 'completed',
              reportText: '顾问提问\n```ovsr-action\n{"action":"ask_human","question":"顾问确认？"}\n```',
            };
          }
        }
        return { status: 'completed', reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```' };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const engine = new CaseEngine({ instanceId: 'sc-r23', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    // 1) review_loop：I1 -> R1(changes_requested) -> I2(rework ask_human) -> 默认 resume 必须 answer_human + writesWorkspace=true
    const rl = engine.startMultiMemberCase({
      requestId: 'req-r23-rl',
      caseId: 'case-r23-rl',
      instanceId: 'sc-r23',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'review_loop',
        title: 'rework ask_human',
        brief: 'brief',
        maxRuns: 8,
        maxReworks: 1,
        independentReview: true,
        peerMode: 'end_turn',
        members: [
          { id: 'author', role: 'author', access: 'write', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'gpt-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const rlSt = store.queryCaseStatus(rl.caseId)!;
    assert.equal(rlSt.exit?.reason, 'ask_human');
    const rlRes = engine.resumeCase({
      requestId: 'req-r23-rl-ans',
      caseId: rl.caseId,
      expectedRevision: rlSt.revision,
      message: '改 A',
    });
    assert.equal(rlRes.plan.kind, 'answer_human');
    assert.deepEqual(rlRes.plan.targetMembers, ['author']);
    assert.equal(rlRes.plan.writesWorkspace, true, '返工作者单独求助恢复必须保留写权限');

    // 2) blind_parallel 圆桌公开后 p1 -> handover adv -> ask_human -> 默认 resume 必须正常路由给 adv
    const sal = engine.startMultiMemberCase({
      requestId: 'req-r23-sal',
      caseId: 'case-r23-salon',
      instanceId: 'sc-r23',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'salon',
        title: 'salon post-blind adv ask_human',
        brief: 'brief',
        maxRuns: 10,
        startMode: 'blind_parallel',
        peerMode: 'end_turn',
        members: [
          { id: 'p1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canHandover: ['adv'] },
          { id: 'p2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(sal.caseId)?.state === 'waiting');
    const salSt = store.queryCaseStatus(sal.caseId)!;
    assert.equal(salSt.exit?.reason, 'ask_human');
    const salRes = engine.resumeCase({
      requestId: 'req-r23-sal-ans',
      caseId: sal.caseId,
      expectedRevision: salSt.revision,
      message: '同意顾问方案',
    });
    assert.equal(salRes.plan.kind, 'answer_human');
    assert.deepEqual(salRes.plan.targetMembers, ['adv']);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-P1#4：初始盲咨公开后持久 Codex 定向续谈发起 ask_peer，返航复用原线程并保留本段补充指令', async () => {
  const dir = makeTempDir('ovsr-r2-p4-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  let c1Turns = 0;
  let capturedDirectResumePrompt = '';
  let capturedReturnCtx: DriverStartContextPort | null = null;

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
    if (rd.memberId === 'c1' && tc.via !== 'ask_return' && rd.segment === 2) {
      capturedDirectResumePrompt = ctx.rawPrompt ?? '';
    }
    if (rd.memberId === 'c1' && tc.via === 'ask_return') {
      capturedReturnCtx = ctx;
    }
    return {
      runId: ctx.runId,
      capabilities: { stop: ctx.adapter === 'codex-gpt' ? 'external' : 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (rd.memberId === 'c1') {
          c1Turns += 1;
          if (c1Turns === 1) {
            return { status: 'completed', reportText: '首轮盲咨\n```ovsr-action\n{"action":"complete"}\n```' };
          }
          if (c1Turns === 2) {
            return {
              status: 'completed',
              bindingPatch: { threadId: 'th-codex-pers-1', turnId: 'turn-c1-2', ephemeral: false },
              reportText: '问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"核实接口"}\n```',
            };
          }
          return {
            status: 'completed',
            bindingPatch: { threadId: 'th-codex-pers-1', turnId: 'turn-c1-3', ephemeral: false },
            reportText: '返航定论\n```ovsr-action\n{"action":"complete"}\n```',
          };
        }
        return { status: 'completed', reportText: '答复完毕\n```ovsr-action\n{"action":"complete"}\n```' };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const engine = new CaseEngine({ instanceId: 'sc-r24', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    const started = engine.startMultiMemberCase({
      requestId: 'req-r24-start',
      caseId: 'case-r24',
      instanceId: 'sc-r24',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'consult',
        title: 'r2 p1-4 codex ask_return thread reuse',
        brief: 'brief',
        maxRuns: 10,
        independentReview: true,
        peerMode: 'end_turn',
        members: [
          { id: 'c1', role: 'peer', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt', ephemeral: false, canAsk: ['adv'] },
          { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    engine.resumeCase({
      requestId: 'req-r24-cont',
      caseId: started.caseId,
      expectedRevision: st1.revision,
      next: 'continue',
      targetMembers: ['c1'],
      message: '本段补充指令：重点核查模块X',
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.ok(capturedReturnCtx, 'c1 必须触发 ask_return 返航');
    const retCtx = capturedReturnCtx as DriverStartContextPort;
    assert.equal(retCtx.ephemeral, false, '非盲续谈返航绝不可被误判 forced_independent_consult 切为临时线程');
    assert.equal(retCtx.threadId, 'th-codex-pers-1', '返航必须复用本段既有持久 Codex 线程');
    assert.match(capturedDirectResumePrompt, /本段补充指令：重点核查模块X/, '直接定向恢复回合必须收到 turn 指令');
    assert.equal(
      (retCtx.rawPrompt ?? '').includes('本段补充指令：重点核查模块X'),
      false,
      '自动预留的 ask_return 严禁越界继承并重复注入 turn 作用域指令',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-P1#5：blind_parallel maxRounds=2 公开第 2 轮首席 ask_human 后转中段盲写，齐卷落 max_rounds_reached 绝不重跑第 2 轮', async () => {
  const dir = makeTempDir('ovsr-r2-p5-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const publicTurnRounds: number[] = [];

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { stage?: string; round?: number };
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (tc.stage === 'salon_turn') {
          publicTurnRounds.push(tc.round ?? 0);
          return {
            status: 'completed',
            reportText: '第 2 轮首席先问人类\n```ovsr-action\n{"action":"ask_human","question":"先确认方向？"}\n```',
          };
        }
        return { status: 'completed', reportText: '盲写完成\n```ovsr-action\n{"action":"complete"}\n```' };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const engine = new CaseEngine({ instanceId: 'sc-r25', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    const started = engine.startMultiMemberCase({
      requestId: 'req-r25-start',
      caseId: 'case-r25',
      instanceId: 'sc-r25',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'salon',
        title: 'r2 p1-5 maxRounds mid-blind',
        brief: 'brief',
        maxRuns: 10,
        maxRounds: 2,
        startMode: 'blind_parallel',
        peerMode: 'end_turn',
        members: [
          { id: 'p1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'ask_human');
    assert.deepEqual(publicTurnRounds, [2]);

    engine.resumeCase({
      requestId: 'req-r25-rev',
      caseId: started.caseId,
      expectedRevision: st1.revision,
      next: 'review',
    });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st2 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st2.exit?.exitClass, 'needs_ruling');
    assert.equal(st2.exit?.reason, 'max_rounds_reached', '中段盲写齐卷后必须识别真实已到第 2 轮并落 max_rounds_reached');
    assert.deepEqual(publicTurnRounds, [2], '绝不可绕过 maxRounds 再次派发公开第 2 轮');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-P1#1：同征询下普通成员 c2 直接 ask_human 与顾问 adv ask_human 并行，两种完成顺序均合并两人并触发多人裁决', async () => {
  const runMixed = async (advFinishesLast: boolean) => {
    const dir = makeTempDir(`ovsr-r3-mix-${advFinishesLast ? 'last' : 'first'}-`);
    const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
    const signals = createSignalsStore(path.join(dir, 'signals'));
    let releaseSecond!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let firstDone = false;

    const drivers = makeFakeDrivers((ctx) => {
      const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
      const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        wait: async (): Promise<DriverRunOutcomePort> => {
          if (rd.memberId === 'c1') {
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"核实"}\n```' };
          }
          if (rd.memberId === 'adv' && tc.via === 'ask_reply') {
            if (advFinishesLast) await gate;
            firstDone = true;
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_human","question":"adv问人类"}\n```' };
          }
          if (rd.memberId === 'c2') {
            if (!advFinishesLast) await gate;
            firstDone = true;
            return { status: 'completed', reportText: '```ovsr-action\n{"action":"ask_human","question":"c2直接问人类"}\n```' };
          }
          return { status: 'completed', reportText: '初轮完成\n```ovsr-action\n{"action":"complete"}\n```' };
        },
        stop: async () => CLEAN_STOP_EVIDENCE,
        dispose: async () => {},
      };
    });
    const engine = new CaseEngine({ instanceId: 'sc-r31', store, drivers, signals, runsDir: path.join(dir, 'runs') });

    try {
      const started = engine.startMultiMemberCase({
        requestId: 'req-r31-start',
        caseId: 'case-r31',
        instanceId: 'sc-r31',
        projectId: 'p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        planInput: {
          template: 'consult',
          title: 'r3 mixed direct and advisor ask_human',
          brief: 'brief',
          maxRuns: 10,
          independentReview: false,
          peerMode: 'end_turn',
          members: [
            { id: 'c1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
            { id: 'c2', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
            { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
          ],
        },
      });
      await waitUntil(() => firstDone);
      await new Promise((r) => setTimeout(r, 40));
      releaseSecond();
      await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

      const st = store.queryCaseStatus(started.caseId)!;
      assert.equal(st.exit?.reason, 'ask_human');
      assert.deepEqual([...(st.exit?.anchor?.askerMemberIds ?? [])].sort(), ['adv', 'c2']);
      assert.equal(st.exit?.anchor?.questionPostIds?.length, 2, '普通成员与顾问的问题帖必须完整合并');

      assert.throws(
        () =>
          engine.resumeCase({
            requestId: 'req-r31-ambig',
            caseId: started.caseId,
            expectedRevision: st.revision,
            message: '不指定 next 必须拦截',
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'ruling_direction_required',
      );
    } finally {
      await engine.disposeAll();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  await runMixed(false);
  await runMixed(true);
});

test('R3-P1#2：review_loop 返工期定向只读顾问续谈单人 ask_human，仅产出 1 个权威问题 ID 且允许默认恢复', async () => {
  const dir = makeTempDir('ovsr-r3-ro-ask-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { stage?: string };
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      wait: async (): Promise<DriverRunOutcomePort> => {
        if (tc.stage === 'implement') {
          return { status: 'completed', reportText: 'I1 完成\n```ovsr-action\n{"action":"complete"}\n```' };
        }
        if (tc.stage === 'review') {
          return { status: 'completed', reportText: '退回\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```' };
        }
        if (rd.memberId === 'author') {
          return { status: 'completed', reportText: '作者问人类\n```ovsr-action\n{"action":"ask_human","question":"作者确认？"}\n```' };
        }
        return { status: 'completed', reportText: '顾问单独问人类\n```ovsr-action\n{"action":"ask_human","question":"顾问确认？"}\n```' };
      },
      stop: async () => CLEAN_STOP_EVIDENCE,
      dispose: async () => {},
    };
  });
  const engine = new CaseEngine({ instanceId: 'sc-r32', store, drivers, signals, runsDir: path.join(dir, 'runs') });

  try {
    const rl = engine.startMultiMemberCase({
      requestId: 'req-r32-start',
      caseId: 'case-r32',
      instanceId: 'sc-r32',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'review_loop',
        title: 'readonly continuation single ask_human',
        brief: 'brief',
        maxRuns: 10,
        maxReworks: 1,
        independentReview: true,
        peerMode: 'end_turn',
        members: [
          { id: 'author', role: 'author', access: 'write', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'gpt-expert', adapter: 'agy-acp' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const stAuthorAsk = store.queryCaseStatus(rl.caseId)!;
    assert.equal(stAuthorAsk.exit?.reason, 'ask_human');

    engine.resumeCase({
      requestId: 'req-r32-adv-cont',
      caseId: rl.caseId,
      expectedRevision: stAuthorAsk.revision,
      next: 'continue',
      targetMembers: ['adv'],
      message: '请顾问评估',
    });
    await waitUntil(() => store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const stAdvAsk = store.queryCaseStatus(rl.caseId)!;
    assert.equal(stAdvAsk.exit?.reason, 'ask_human');
    assert.deepEqual(stAdvAsk.exit?.anchor?.askerMemberIds, ['adv']);
    assert.equal(stAdvAsk.exit?.anchor?.questionPostIds?.length, 1, '单人只读续谈 ask_human 绝不可同时保留 reply 与 question 两个 ID');

    const resAdv = engine.resumeCase({
      requestId: 'req-r32-adv-ans',
      caseId: rl.caseId,
      expectedRevision: stAdvAsk.revision,
      message: '确认方案',
    });
    assert.equal(resAdv.plan.kind, 'answer_human');
    assert.deepEqual(resAdv.plan.targetMembers, ['adv']);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
