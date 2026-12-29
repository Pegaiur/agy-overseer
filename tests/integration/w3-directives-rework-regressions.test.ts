// tests/integration/w3-directives-rework-regressions.test.ts — W3 盲审返工专项回归（交接席收 public 指令+续聊去重、冷启 ask_return 零越界继承 turn、旧库未 trim 重放兼容）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('waitUntil 超时');
}

function makeFakeDrivers(
  onStart: (ctx: DriverStartContextPort) => DriverRunHandlePort | Promise<DriverRunHandlePort>,
): DriverRegistryPort {
  const baseCaps = {
    stop: 'process' as const,
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none' as const,
    defaultMemoryScope: null,
  };
  const makeAdapter = (id: 'agy-acp' | 'codex-gpt' | 'hermes-acp'): DriverPort => ({
    id,
    capabilities: { stop: 'process' },
    start: (ctx) => Promise.resolve(onStart(ctx)),
  });
  const map = new Map<string, DriverPort>([
    ['agy-acp', makeAdapter('agy-acp')],
    ['codex-gpt', makeAdapter('codex-gpt')],
    ['hermes-acp', makeAdapter('hermes-acp')],
  ]);
  return {
    getAdapter: (id) => map.get(id)!,
    hasAdapter: (id) => map.has(id),
    probe: async (id) => ({
      id,
      available: true,
      reason: null,
      warnings: [],
      capabilities: {
        ...baseCaps,
        adapter: id,
        role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
        memoryIsolation: id === 'hermes-acp' ? 'session_rules' : 'none',
        defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
      },
    }),
    disposeAll: async () => {},
  };
}

function makeBindingWithDelivered(
  base: Record<string, unknown>,
  ctx: DriverStartContextPort,
): Record<string, unknown> {
  const meta = ctx.pendingDeliveryMeta;
  return {
    ...base,
    ...(meta?.deliveredReplyPostIds?.length ? { deliveredReplyPostIds: [...meta.deliveredReplyPostIds] } : {}),
    ...(meta?.deliveredDirectivePostIds?.length
      ? { deliveredDirectivePostIds: [...meta.deliveredDirectivePostIds] }
      : {}),
    ...(meta?.deliveredEntryPaths ? { deliveredEntryPaths: [...meta.deliveredEntryPaths] } : {}),
    ...(typeof meta?.deliveredPeerGuide === 'boolean' ? { deliveredPeerGuide: meta.deliveredPeerGuide } : {}),
  };
}

test('W3-R1（P1#1）：salon 首席收到 public 指令后 handover 给接手席，接手席同时收到 public 指令与交接指令，后续 delta 零重复注入', async () => {
  const dir = makeTempDir('ovsr-w3-handover-');
  const projDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const worktreesDir = path.join(dir, 'worktrees');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  const records: Array<{
    readonly runId: string;
    readonly memberId: string;
    readonly segment: number;
    readonly via?: string;
    readonly rawPrompt: string;
  }> = [];
  let turnSeq = 0;
  let p1HandedOver = false;

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
    records.push({
      runId: ctx.runId,
      memberId: ctx.memberId,
      segment: ctx.segment,
      via: tc.via,
      rawPrompt: ctx.rawPrompt ?? '',
    });
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: true,
      stop: async () => null,
      wait: async (): Promise<DriverRunOutcomePort> => {
        const myTurn = ++turnSeq;
        const threadId = ctx.threadId ?? `thr-${ctx.memberId}`;
        await ctx.hooks?.onStarted?.({
          activityText: 'started',
          binding: makeBindingWithDelivered(
            { threadId, turnId: `turn-${myTurn}`, ...(ctx.sessionMeta ?? {}) },
            ctx,
          ),
        });

        if (ctx.segment === 1 && ctx.memberId === 'p1') {
          return {
            status: 'completed',
            reportText: '首轮请宿主定向。\n```ovsr-action\n{"action":"ask_human","question":"请给公共裁决"}\n```',
          };
        }
        // segment 2: p1 首次收到 public 指令后交接给 p2
        if (ctx.segment === 2 && ctx.memberId === 'p1' && !p1HandedOver) {
          p1HandedOver = true;
          return {
            status: 'completed',
            reportText: '请 p2 接手落实。\n```ovsr-action\n{"action":"handover","to":"p2","nextStep":"按公共裁决核对边界"}\n```',
          };
        }
        // segment 2: p2 经 handover 接手 -> 隐式完成 -> 回绕进入新一轮 p1 -> p2（delta！）
        if (ctx.segment === 2 && ctx.memberId === 'p2' && tc.via === 'handover') {
          return {
            status: 'completed',
            reportText: 'p2 接手完成首轮，继续进入下一轮对齐。',
          };
        }
        if (ctx.segment === 2 && ctx.memberId === 'p1') {
          return {
            status: 'completed',
            reportText: 'p1 下一轮同意收敛。\n```ovsr-action\n{"action":"complete"}\n```',
          };
        }
        return {
          status: 'completed',
          reportText: 'p2 后续 delta 同意收敛。\n```ovsr-action\n{"action":"complete"}\n```',
        };
      },
    };
  });

  const engine = new CaseEngine({ instanceId: 'inst-w3-r1', store, drivers, signals, runsDir, worktreesDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-ho-start',
        template: 'salon',
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRuns: 10,
        projectPath: projDir,
        brief: '交接与 public 指令集成回归',
        members: [
          { id: 'p1', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read', canHandover: ['p2'] },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;

    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-ho-resume',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        message: '公共裁决正文：全员须核查交接链路',
        messageScope: 'public',
      },
    })) as { directivePostId: number };

    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting' && s.exit?.reason === 'salon_converged';
    });

    const p2Handover = records.find((r) => r.segment === 2 && r.memberId === 'p2' && r.via === 'handover')!;
    assert.ok(p2Handover, 'p2 必须经 handover 启动');
    assert.ok(p2Handover.rawPrompt.includes('公共裁决正文：全员须核查交接链路'), '接手席必须收到 public 指令正文');
    assert.ok(p2Handover.rawPrompt.includes('[交接指令]\n按公共裁决核对边界'), '接手席必须同时保留交接指令');
    const p2HoRun = store.queryRunDetail(p2Handover.runId, 'internal_gather')!;
    assert.deepEqual(p2HoRun.binding['deliveredDirectivePostIds'], [resumed.directivePostId]);

    const p2Delta = records.find((r) => r.segment === 2 && r.memberId === 'p2' && r.via !== 'handover')!;
    assert.ok(p2Delta, 'p2 必须在后续轮次走 delta 续聊');
    assert.ok(p2Delta.rawPrompt.includes('[同一会话增量续聊]'));
    assert.equal(
      p2Delta.rawPrompt.includes('公共裁决正文：全员须核查交接链路'),
      false,
      '接手席已真实送达并记账后，后续 delta 严禁重复注入同一 public 指令',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-R2（P1#2）：非连续冷启驱动（hermes-acp）自动 ask_return 严禁越界继承并重投原 Run 的 turn 私有指令', async () => {
  const dir = makeTempDir('ovsr-w3-askret-');
  const projDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));

  let directResumePrompt = '';
  let askReturnPrompt = '';
  let askReturnRunId = '';

  const drivers = makeFakeDrivers((ctx) => {
    const rd = store.queryRunDetail(ctx.runId, 'internal_gather')!;
    const tc = (rd.input['turnContext'] ?? {}) as { via?: string };
    if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via !== 'ask_return') {
      directResumePrompt = ctx.rawPrompt ?? '';
    }
    if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via === 'ask_return') {
      askReturnPrompt = ctx.rawPrompt ?? '';
      askReturnRunId = ctx.runId;
    }
    return {
      runId: ctx.runId,
      capabilities: { stop: 'process' },
      endTurnReceived: true,
      stop: async () => null,
      wait: async (): Promise<DriverRunOutcomePort> => {
        await ctx.hooks?.onStarted?.({
          activityText: 'started',
          binding: makeBindingWithDelivered({}, ctx),
        });
        if (ctx.segment === 1) {
          return { status: 'completed', reportText: '首轮完成\n```ovsr-action\n{"action":"complete"}\n```' };
        }
        if (ctx.segment === 2 && ctx.memberId === 'c1' && tc.via !== 'ask_return') {
          return {
            status: 'completed',
            reportText: '先问顾问\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"核实字段"}\n```',
          };
        }
        if (ctx.memberId === 'adv') {
          return { status: 'completed', reportText: '顾问答复：字段安全。' };
        }
        return { status: 'completed', reportText: '返航收尾\n```ovsr-action\n{"action":"complete"}\n```' };
      },
    };
  });

  const engine = new CaseEngine({ instanceId: 'inst-w3-r2', store, drivers, signals, runsDir });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-ar-start',
        template: 'consult',
        independentReview: false,
        peerMode: 'end_turn',
        maxRuns: 10,
        projectPath: projDir,
        brief: '冷启 ask_return 隔离回归',
        members: [
          { id: 'c1', role: 'peer', workerId: 'hermes-acp', adapter: 'hermes-acp', purpose: 'consult', access: 'read', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;

    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-ar-resume',
        caseId: started.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        targetMembers: ['c1'],
        message: '仅限本轮的私有定向指令',
        messageScope: 'turn',
      },
    });

    await waitUntil(() => {
      const s = store.queryCaseStatus(started.caseId);
      return s?.segment === 2 && s.state === 'waiting';
    });

    assert.ok(directResumePrompt.includes('仅限本轮的私有定向指令'), 'resume 直接预留的首 Run 必须收到 turn 指令');
    assert.ok(askReturnRunId.length > 0, '必须触发自动 ask_return');
    const retRun = store.queryRunDetail(askReturnRunId, 'internal_gather')!;
    assert.equal(retRun.input['directivePostId'], undefined, '自动预留的 ask_return 不得继承原 Run 的 directivePostId');
    assert.equal(
      askReturnPrompt.includes('仅限本轮的私有定向指令'),
      false,
      '冷启 ask_return 严禁越界重复投递 turn 私有指令',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-R3（P2#4）：历史旧库含首尾空白 message 的 resume 控制帖原样重放兼容，同时保持新请求 messageScope 严格冲突校验', async () => {
  const dir = makeTempDir('ovsr-w3-legacy-replay-');
  const projDir = path.join(dir, 'repo');
  fs.mkdirSync(projDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const started = store.startCase({
      requestId: 'req-leg-start',
      instanceId: 'inst-w3-r3',
      projectId: 'proj-leg',
      projectRoot: projDir,
      frozenCwd: projDir,
      workspace: { cwd: projDir, checkoutRoot: projDir, checkoutKey: `dir:${projDir}`, repoKey: `dir:${projDir}`, cwdRel: '.', gitState: 'non_git' },
      title: '旧库重放兼容',
      brief: '旧案简报',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: '{"legacy":1}',
    });
    const settled = store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'inst-w3-r3',
      status: 'completed',
      result: { summary: 'done' },
      ovsrAction: { action: 'ask_human', question: '请确认' },
    });
    const baseRevision = settled.revision;

    // 模拟 W2 历史库：写入未 trim 的 canonicalIntent 且无 messageScope 的旧 control(resume) 帖
    const rawUntrimmed = '  核查接口  ';
    const legacyIntent = canonicalIntent({
      action: 'resume',
      caseId: started.caseId,
      next: 'continue',
      message: rawUntrimmed,
    });
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, 2, 'control', 'req-w2-untrimmed', ?, ?, ?)`,
        )
        .run(
          started.caseId,
          JSON.stringify({
            action: 'resume',
            canonicalIntent: legacyIntent,
            message: rawUntrimmed,
            plan: {
              kind: 'continue',
              next: 'continue',
              stage: 'single',
              writesWorkspace: false,
              autoDerived: false,
              targetMembers: ['m1'],
              extraRuns: 0,
            },
          }),
          JSON.stringify({
            accepted: true,
            requestId: 'req-w2-untrimmed',
            caseId: started.caseId,
            action: 'resume',
            state: 'running',
            revision: baseRevision + 1,
            segment: 2,
            previousSegment: 1,
            waitId: `${started.caseId}.s2`,
            extraRuns: 0,
            next: 'continue',
            plan: {
              kind: 'continue',
              next: 'continue',
              stage: 'single',
              writesWorkspace: false,
              autoDerived: false,
              targetMembers: ['m1'],
              extraRuns: 0,
            },
          }),
          '2026-12-28T00:00:00Z',
        );
    } finally {
      rawDb.close();
    }

    // 1. 原样重放（不带 messageScope，保留首尾空白）-> 命中历史兼容返回 replayed: true
    const replayed = store.resumeCase({
      requestId: 'req-w2-untrimmed',
      caseId: started.caseId,
      expectedRevision: baseRevision,
      next: 'continue',
      message: rawUntrimmed,
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.segment, 2);

    // 2. 同号重放但附加显式 messageScope -> 严格报 REQUEST_CONFLICT
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'req-w2-untrimmed',
          caseId: started.caseId,
          expectedRevision: baseRevision,
          next: 'continue',
          message: rawUntrimmed,
          messageScope: 'public',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
