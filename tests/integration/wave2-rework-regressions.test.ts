// tests/integration/wave2-rework-regressions.test.ts — Wave 2 盲审返工专项回归（P1-1、P1-2、P2-3、P2-4、P2-5、review_loop 原 Q 仲裁）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver, type FakeRunController } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, buildMultiMemberPromptBundle } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string): WorkspaceProbeResult {
  return {
    cwd: dir,
    checkoutRoot: dir,
    checkoutKey: `dir:${dir.toLowerCase()}`,
    repoKey: `dir:${dir.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

function makeServiceEnv(prefix: string, driver: ReturnType<typeof createFakeDriver>) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const sigDir = path.join(dir, 'signals');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sigDir, { recursive: true });
  return {
    dir,
    repoDir,
    runsDir,
    registry: new DriverRegistry().registerAdapter(driver),
    signals: createSignalsStore(sigDir),
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timeout');
}

test('P1-1：普通 consult 中 A 发起 ask_peer → B 先答完 → ask_reply 在途不提前结算，完成后正常 ask_gather 返航', async () => {
  const ctrls = new Map<string, FakeRunController>();
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      ctrls.set(ctx.runId, ctrl);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted({ activityText: `ACT_${ctx.memberId}` });
    },
  });
  const env = makeServiceEnv('ovsr-w2-p1-1-', driver);
  const store = await openStore(':memory:');
  const engine = new CaseEngine({
    instanceId: 'sc-p1-1',
    store,
    drivers: env.registry,
    signals: env.signals,
    runsDir: env.runsDir,
  });
  const service = new SidecarService({ engine, store, drivers: env.registry });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'w2-p1-1-start',
        template: 'consult',
        brief: 'ordinary consult ask_peer wait test',
        projectPath: env.repoDir,
        independentReview: false,
        peerMode: 'end_turn',
        maxRuns: 8,
        members: [
          { id: 'A', role: 'advisor', workerId: 'fake', adapter: 'fake', canAsk: ['B'] },
          { id: 'B', role: 'advisor', workerId: 'fake', adapter: 'fake' },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    const [aRun, bRun] = started.runIds as [string, string];
    await waitUntil(() => ctrls.has(aRun) && ctrls.has(bRun));

    // 1. A 发起 ask_peer 给 B，产生 ask_reply 子 Run
    ctrls.get(aRun)!.complete({
      reportText: '需要向 B 求证。\n```ovsr-action\n{"action":"ask_peer","to":"B","question":"确认边界条件？"}\n```',
    });
    await waitUntil(() => {
      const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' });
      return Boolean(detail?.runs.some((r) => r.runId !== aRun && r.runId !== bRun && r.memberId === 'B'));
    });

    const askReplyRun = store
      .queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!
      .runs.find((r) => r.runId !== aRun && r.runId !== bRun && r.memberId === 'B')!;
    await waitUntil(() => ctrls.has(askReplyRun.runId));

    // 2. B 的直接答卷先完成，此时 ask_reply 仍在途 -> Case 必须保持 running，严禁提前结算 partial_failure
    ctrls.get(bRun)!.complete({ reportText: 'B_DIRECT_ANSWER' });
    await waitUntil(() => store.queryRunStatus(bRun, 'internal_gather')?.status === 'completed');
    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'running', 'ask_reply 在途时严禁提前结算');

    // 3. ask_reply 完成后正常 ask_gather 并返航给 A
    ctrls.get(askReplyRun.runId)!.complete({ reportText: 'B_ASK_REPLY_OK' });
    await waitUntil(() => {
      const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' });
      return Boolean(detail?.runs.some((r) => r.memberId === 'A' && r.runId !== aRun));
    });

    const detailMid = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!;
    assert.equal(
      detailMid.posts.some((p) => p.kind === 'gather' && p.payload['kind'] === 'ask_gather'),
      true,
      '必须正常生成 ask_gather 广播',
    );
    const aReturnRun = detailMid.runs.find((r) => r.memberId === 'A' && r.runId !== aRun)!;
    await waitUntil(() => ctrls.has(aReturnRun.runId));

    ctrls.get(aReturnRun.runId)!.complete({ reportText: 'A_FINAL_AFTER_RETURN' });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const finalStatus = store.queryCaseStatus(started.caseId)!;
    assert.equal(finalStatus.reason, 'consult_gathered');
  } finally {
    store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('P1-2：Q1 已广播 → 开 Q2 缺卷 → 基于 Q1 rework 失败后，双 publish 入口均拒绝误公开 Q2', async () => {
  const dir = makeTempDir('ovsr-w2-p1-2-');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const started = store.startMultiMemberCase({
      requestId: 'w2-p1-2-start',
      instanceId: 'sc-p1-2',
      projectId: 'proj-p1-2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'review_loop',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'p1-2 stale publish guard',
        maxRuns: 12,
        maxReworks: 3,
        members: [
          { id: 'author', role: 'author', workerId: 'fake', adapter: 'fake', access: 'write' },
          { id: 'r1', role: 'reviewer', workerId: 'fake', adapter: 'fake' },
          { id: 'r2', role: 'reviewer', workerId: 'fake', adapter: 'fake' },
        ],
      },
    });
    const authorRun1 = started.runIds[0]!;

    // 1. 交付 V1 并自动进入 Q1
    const v1Settled = store.settleRunAndAdvanceWithSavepoint({
      runId: authorRun1,
      instanceId: 'sc-p1-2',
      status: 'completed',
      delivery: { payload: { summary: 'V1' } },
      planAdvance: ({ deliveryPostId }) => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          cycle: 0,
          deliveryPostId: deliveryPostId!,
          setCurrentQ: true,
          triggerPost: {
            kind: 'question',
            toMembers: ['r1', 'r2'],
            payload: { kind: 'review_solicit', stage: 'review', cycle: 0, deliveryPostId, independentReview: true },
          },
          runs: [
            { memberId: 'r1', adapter: 'fake', purpose: 'review', access: 'read', inputPayload: {}, turnContext: { stage: 'review', cycle: 0, deliveryPostId: deliveryPostId! } },
            { memberId: 'r2', adapter: 'fake', purpose: 'review', access: 'read', inputPayload: {}, turnContext: { stage: 'review', cycle: 0, deliveryPostId: deliveryPostId! } },
          ],
        },
      }),
    });
    const v1 = v1Settled.deliveryPostId!;
    const [q1r1, q1r2] = v1Settled.reservedRunIds as [string, string];
    const q1 = store.queryCaseStatus(started.caseId)!.currentQ;

    // 2. Q1 齐卷广播 G1，等待裁决
    store.settleRunAndAdvanceWithSavepoint({
      runId: q1r1,
      instanceId: 'sc-p1-2',
      status: 'completed',
      reply: { refPostId: q1, payload: { text: 'Q1_R1_CHANGES', action: 'complete', outcome: 'changes_requested' } },
    });
    const q1Done = store.settleRunAndAdvanceWithSavepoint({
      runId: q1r2,
      instanceId: 'sc-p1-2',
      status: 'completed',
      reply: { refPostId: q1, payload: { text: 'Q1_R2_APPROVED', action: 'complete', outcome: 'approved' } },
      planAdvance: () => ({
        broadcast: {
          kind: 'gather',
          refPostId: q1,
          toMembers: ['r1', 'r2'],
          payload: { solicitPostId: q1, deliveryPostId: v1, independentReview: true, replyPostIds: [] },
        },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'review_changes_requested',
            anchor: { stage: 'review', cycle: 0, deliveryPostId: v1, solicitPostId: q1 },
          }),
        },
      }),
    });
    const g1 = q1Done.broadcastPostId!;

    // 3. 显式开 Q2，Q2 部分缺卷（r1 完成，r2 失败）
    const q2Res = store.resumeCase({
      requestId: 'w2-p1-2-q2',
      caseId: started.caseId,
      expectedRevision: store.queryCaseStatus(started.caseId)!.revision,
      next: 'review',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-p1-2',
        kind: 'resume',
        stage: 'review',
        cycle: 0,
        deliveryPostId: v1,
        setCurrentQ: true,
        triggerPost: {
          kind: 'question',
          toMembers: ['r1', 'r2'],
          payload: { kind: 'review_solicit', stage: 'review', cycle: 0, deliveryPostId: v1, independentReview: true },
        },
        runs: [
          { memberId: 'r1', adapter: 'fake', purpose: 'review', access: 'read', inputPayload: { resumeKind: 'review' }, turnContext: { stage: 'review', cycle: 0, deliveryPostId: v1 } },
          { memberId: 'r2', adapter: 'fake', purpose: 'review', access: 'read', inputPayload: { resumeKind: 'review' }, turnContext: { stage: 'review', cycle: 0, deliveryPostId: v1 } },
        ],
      }),
    });
    const [q2r1, q2r2] = q2Res.runIds as [string, string];
    const q2 = store.queryCaseStatus(started.caseId)!.currentQ;
    assert.ok(q2 > q1);
    store.settleRunAndAdvanceWithSavepoint({
      runId: q2r1,
      instanceId: 'sc-p1-2',
      status: 'completed',
      reply: { refPostId: q2, payload: { text: 'Q2_R1_REPLY' } },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: q2r2,
      instanceId: 'sc-p1-2',
      status: 'failed',
      reason: 'q2_r2_err',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'review_incomplete',
            anchor: { stage: 'review', cycle: 0, deliveryPostId: v1, solicitPostId: q2 },
          }),
        },
      }),
    });

    // 4. 基于 Q1 广播 G1 发起 rework（V1 未变），rework 失败 -> 出口锚点已是 rework + G1
    const rwRes = store.resumeCase({
      requestId: 'w2-p1-2-rework',
      caseId: started.caseId,
      expectedRevision: store.queryCaseStatus(started.caseId)!.revision,
      next: 'rework',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-p1-2',
        kind: 'resume',
        stage: 'rework',
        cycle: 1,
        deliveryPostId: v1,
        triggerPost: {
          kind: 'note',
          toMembers: ['author'],
          payload: { kind: 'rework', stage: 'rework', cycle: 1, deliveryPostId: v1, broadcastPostId: g1 },
        },
        runs: [
          {
            memberId: 'author',
            adapter: 'fake',
            purpose: 'rework',
            access: 'write',
            inputPayload: { resumeKind: 'rework', broadcastPostId: g1 },
            turnContext: { stage: 'rework', cycle: 1, deliveryPostId: v1, broadcastPostId: g1 },
          },
        ],
      }),
    });
    const rwFail = store.settleRunAndAdvanceWithSavepoint({
      runId: rwRes.runIds![0]!,
      instanceId: 'sc-p1-2',
      status: 'failed',
      reason: 'rework_crash',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'rework_crash',
            anchor: { stage: 'rework', cycle: 1, deliveryPostId: v1, broadcastPostId: g1 },
          }),
        },
      }),
    });

    // 5. 两个 publish 入口都必须拒绝误公开 Q2！
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'w2-p1-2-bad-res-pub',
          caseId: started.caseId,
          expectedRevision: rwFail.revision,
          next: 'publish',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'no_ready_blind_review',
    );
    assert.throws(
      () =>
        store.publishBroadcastAndReserve({
          requestId: 'w2-p1-2-bad-direct-pub',
          caseId: started.caseId,
          expectedRevision: rwFail.revision,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'no_ready_blind_review',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-3：历史仅内嵌 gather.payload.replies 的广播在 rework、salon_turn 与非盲 consult 中均保留正文', async () => {
  const dir = makeTempDir('ovsr-w2-p2-3-');
  const dbPath = path.join(dir, 'legacy-embedded.sqlite');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(dbPath);
  const rawDb = new DatabaseSync(dbPath);
  try {
    const ws = makeWs(dir);
    for (const cfg of [
      { key: 'rework', template: 'review_loop' as const, stage: 'rework' as const, members: [{ id: 'a', role: 'author', workerId: 'fake', adapter: 'fake', access: 'write' as const }, { id: 'r', role: 'reviewer', workerId: 'fake', adapter: 'fake' }] },
      { key: 'salon', template: 'salon' as const, stage: 'salon_turn' as const, members: [{ id: 'a', role: 'peer', workerId: 'fake', adapter: 'fake' }, { id: 'b', role: 'peer', workerId: 'fake', adapter: 'fake' }] },
      { key: 'consult', template: 'consult' as const, stage: 'consult' as const, members: [{ id: 'a', role: 'advisor', workerId: 'fake', adapter: 'fake' }, { id: 'b', role: 'advisor', workerId: 'fake', adapter: 'fake' }] },
    ]) {
      const st = store.startMultiMemberCase({
        requestId: `w2-p2-3-${cfg.key}`,
        instanceId: 'sc-p2-3',
        projectId: `proj-${cfg.key}`,
        projectRoot: dir,
        frozenCwd: dir,
        workspace: ws,
        planInput: {
          template: cfg.template,
          protocolVersion: PROTOCOL_VERSION,
          brief: `legacy embedded ${cfg.key}`,
          ...(cfg.template === 'consult' ? { independentReview: false } : {}),
          ...(cfg.template === 'salon' ? { startMode: 'sequential' } : {}),
          members: cfg.members,
        },
      });
      const marker = `LEGACY_EMBEDDED_${cfg.key.toUpperCase()}_BODY`;
      const solicitId = st.solicitPostId ?? Number(
        rawDb
          .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, payload_json, created_at) VALUES (?, 1, 'question', NULL, ?, ?, ?)`)
          .run(st.caseId, JSON.stringify(['a', 'b']), JSON.stringify({ independentReview: true }), new Date().toISOString())
          .lastInsertRowid,
      );
      const gatherId = Number(
        rawDb
          .prepare(`INSERT INTO posts (case_id, segment, kind, ref_post_id, to_members_json, payload_json, created_at) VALUES (?, 1, 'gather', ?, ?, ?, ?)`)
          .run(
            st.caseId,
            solicitId,
            JSON.stringify(['a', 'b']),
            JSON.stringify({
              solicitPostId: solicitId,
              replies: [{ fromMember: 'b', preview: marker, payload: { text: marker } }],
            }),
            new Date().toISOString(),
          )
          .lastInsertRowid,
      );
      rawDb.prepare(`UPDATE runs SET input_json = ? WHERE id = ?`).run(
        JSON.stringify({
          turnContext: {
            stage: cfg.stage,
            ...(cfg.stage === 'rework' ? { broadcastPostId: gatherId } : {}),
          },
        }),
        st.runIds[0]!,
      );
      const bundle = buildMultiMemberPromptBundle({
        store,
        caseId: st.caseId,
        segment: 1,
        runId: st.runIds[0]!,
        memberId: 'a',
        brief: `legacy embedded ${cfg.key}`,
        runsDir,
        inlinePeerActive: false,
        allowedAskTargets: [],
      });
      assert.equal(bundle.rawPrompt.includes(marker), true, `${cfg.key} 必须兼容仅内嵌 gather.payload.replies`);
    }
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-4：queryRunListView 跨多案读取零逐案 SELECT state FROM cases 查询', async () => {
  const dir = makeTempDir('ovsr-w2-p2-4-');
  const dbPath = path.join(dir, 'sql-count.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);
    store.startMultiMemberCase({
      requestId: 'w2-p2-4-c1',
      instanceId: 'sc-sql',
      projectId: 'proj-sql',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'sql count case 1',
        independentReview: true,
        members: [
          { id: 'r1', role: 'advisor', workerId: 'fake', adapter: 'fake' },
          { id: 'r2', role: 'advisor', workerId: 'fake', adapter: 'fake' },
        ],
      },
    });
    store.startCase({
      requestId: 'w2-p2-4-c2',
      instanceId: 'sc-sql',
      projectId: 'proj-sql',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: 'sql count case 2',
      brief: 'sql count case 2',
      adapter: 'fake',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: '{"action":"start","case":2}',
    });

    let stateSelectCount = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
      if (/SELECT\s+state\s+FROM\s+cases/i.test(sql)) stateSelectCount += 1;
      return origPrepare.call(this, sql);
    };
    try {
      const res = store.queryListRunsView({ detail: 'compact', limit: 20 });
      assert.equal(res.runs.length, 3);
      assert.equal(stateSelectCount, 0, '列表读取不得触发任何逐案 SELECT state FROM cases');
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-5 & P2-6：publish 幂等重放保留 incomplete/missingMembers，且 review_loop 原 Q1 补跑继承 deliveryPostId/cycle 并重入 5 级仲裁', async () => {
  const ctrls = new Map<string, FakeRunController>();
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      ctrls.set(ctx.runId, ctrl);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted({ activityText: `ACT_${ctx.memberId}` });
    },
  });
  const env = makeServiceEnv('ovsr-w2-p2-56-', driver);
  const store = await openStore(':memory:');
  const engine = new CaseEngine({
    instanceId: 'sc-p2-56',
    store,
    drivers: env.registry,
    signals: env.signals,
    runsDir: env.runsDir,
  });
  const service = new SidecarService({ engine, store, drivers: env.registry });

  try {
    // A. 双 publish 入口幂等重放均保留 incomplete / missingMembers，且 published 省略 next 需显式裁决
    for (const mode of ['resume', 'direct'] as const) {
      const st = store.startMultiMemberCase({
        requestId: `w2-p2-5-${mode}-start`,
        instanceId: 'sc-p2-56',
        projectId: `proj-p2-5-${mode}`,
        projectRoot: env.repoDir,
        frozenCwd: env.repoDir,
        workspace: makeWs(env.repoDir),
        planInput: {
          template: 'consult',
          protocolVersion: PROTOCOL_VERSION,
          brief: `replay ${mode}`,
          independentReview: true,
          members: [
            { id: 'A', role: 'advisor', workerId: 'fake', adapter: 'fake' },
            { id: 'B', role: 'advisor', workerId: 'fake', adapter: 'fake' },
          ],
        },
      });
      const q = st.solicitPostId!;
      store.settleRunAndAdvanceWithSavepoint({
        runId: st.runIds[0]!,
        instanceId: 'sc-p2-56',
        status: 'completed',
        reply: { refPostId: q, payload: { text: 'A_OK' } },
      });
      const bFail = store.settleRunAndAdvanceWithSavepoint({
        runId: st.runIds[1]!,
        instanceId: 'sc-p2-56',
        status: 'failed',
        reason: 'b_err',
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({ class: 'fault', reason: 'partial_failure', anchor: { stage: 'consult', solicitPostId: q } }),
          },
        }),
      });
      if (mode === 'resume') {
        const first = store.resumeCase({ requestId: 'w2-p2-5-res-pub', caseId: st.caseId, expectedRevision: bFail.revision, next: 'publish' });
        const replay = store.resumeCase({ requestId: 'w2-p2-5-res-pub', caseId: st.caseId, expectedRevision: bFail.revision, next: 'publish' });
        assert.equal(first.incomplete, true);
        assert.deepEqual(first.missingMembers, ['B']);
        assert.equal(replay.replayed, true);
        assert.equal(replay.incomplete, true);
        assert.deepEqual(replay.missingMembers, ['B']);
        assert.throws(
          () => store.resumeCase({ requestId: 'w2-p2-5-res-omit', caseId: st.caseId, expectedRevision: first.revision }),
          (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        );
      } else {
        const first = store.publishBroadcastAndReserve({ requestId: 'w2-p2-5-dir-pub', caseId: st.caseId, expectedRevision: bFail.revision });
        const replay = store.publishBroadcastAndReserve({ requestId: 'w2-p2-5-dir-pub', caseId: st.caseId, expectedRevision: bFail.revision });
        assert.equal(first.incomplete, true);
        assert.deepEqual(first.missingMembers, ['B']);
        assert.equal(replay.replayed, true);
        assert.equal(replay.incomplete, true);
        assert.deepEqual(replay.missingMembers, ['B']);
      }
    }

    // B. 真实 review_loop 原 Q1 补跑（省略 next / targetMembers），继承 deliveryPostId/cycle 并重入 5 级仲裁
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'w2-rl-start',
        template: 'review_loop',
        brief: 'real review_loop Q1 refill arbitration',
        projectPath: env.repoDir,
        maxRuns: 10,
        maxReworks: 2,
        members: [
          { id: 'author', role: 'author', workerId: 'fake', adapter: 'fake', access: 'write' },
          { id: 'R1', role: 'reviewer', workerId: 'fake', adapter: 'fake' },
          { id: 'R2', role: 'reviewer', workerId: 'fake', adapter: 'fake' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    const a1 = started.runIds[0]!;
    await waitUntil(() => ctrls.has(a1));
    ctrls.get(a1)!.complete({ reportText: 'DELIVERY_V1\n```ovsr-action\n{"action":"complete"}\n```' });
    await waitUntil(() => store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!.runs.length === 3);

    const stAfterV1 = store.queryCaseStatus(started.caseId)!;
    const v1 = stAfterV1.currentV;
    const q1 = stAfterV1.currentQ;
    const revRuns = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!.runs.filter((r) => r.purpose === 'review');
    const r1Run = revRuns.find((r) => r.memberId === 'R1')!;
    const r2Run = revRuns.find((r) => r.memberId === 'R2')!;
    await waitUntil(() => ctrls.has(r1Run.runId) && ctrls.has(r2Run.runId));

    ctrls.get(r1Run.runId)!.complete({ reportText: '发现阻塞缺陷。\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```' });
    await waitUntil(() => store.queryRunStatus(r1Run.runId, 'internal_gather')?.status === 'completed');
    ctrls.get(r2Run.runId)!.fail('r2_transient_err');
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const failSt = store.queryCaseStatus(started.caseId)!;
    assert.equal(failSt.blockingBlind.state, 'failed_incomplete');
    assert.equal(failSt.blockingBlind.solicitPostId, q1);

    // 省略 next 与 targetMembers：自动仅补跑 R2，复用原 Q1，继承 deliveryPostId/cycle=0
    const refill = (await service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'w2-rl-refill', caseId: started.caseId, expectedRevision: failSt.revision },
    })) as { runIds: string[]; plan: { kind: string; reuseSolicitPostId?: number; targetMembers: string[] } };
    assert.equal(refill.plan.kind, 'review');
    assert.equal(refill.plan.reuseSolicitPostId, q1);
    assert.deepEqual(refill.plan.targetMembers, ['R2']);
    assert.equal(store.queryCaseStatus(started.caseId)!.currentQ, q1);

    const r2RetryId = refill.runIds[0]!;
    const r2RetryDetail = store.queryRunDetail(r2RetryId, 'internal_gather')!;
    const tc = r2RetryDetail.input['turnContext'] as Record<string, unknown>;
    assert.equal(tc['solicitPostId'], q1);
    assert.equal(tc['deliveryPostId'], v1);
    assert.equal(tc['cycle'], 0);

    // R2 补跑返回合法 approve -> 与 R1 changes_requested 合并重入 5 级仲裁（changes_requested 优先自动发起 rework cycle=1）
    await waitUntil(() => ctrls.has(r2RetryId));
    ctrls.get(r2RetryId)!.complete({ reportText: '通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' });
    await waitUntil(() =>
      store
        .queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!
        .runs.some((r) => r.purpose === 'rework'),
    );
    const afterRefillGather = store
      .queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!
      .posts.filter((p) => p.kind === 'gather' && p.refPostId === q1);
    assert.equal(afterRefillGather.length, 1, '原 Q1 补齐后必须产出唯一 gather 广播');
    assert.equal((afterRefillGather[0]!.payload['replyPostIds'] as number[]).length, 2);
    const stAfterRefill = store.queryCaseStatus(started.caseId)!;
    assert.equal(stAfterRefill.blindReviewPending, false);
    const rwRun = store
      .queryCaseDetail(started.caseId, { viewer: 'internal_gather' })!
      .runs.find((r) => r.purpose === 'rework');
    assert.ok(rwRun, '原 Q1 补齐合并 R1(changes_requested) + R2(approve) 必须触发自动返工');
    const rwDetail = store.queryRunDetail(rwRun.runId, 'internal_gather')!;
    const rwTc = rwDetail.input['turnContext'] as Record<string, unknown>;
    assert.equal(rwTc['cycle'], 1);
    assert.equal(rwTc['deliveryPostId'], v1);
    assert.equal(rwTc['broadcastPostId'], afterRefillGather[0]!.id);
  } finally {
    store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('Wave 2 B5 时序预算回归：圆桌中途插入盲审局部公开后，最新广播选中答卷优先保底不被旧公开发言挤出', async () => {
  const dir = makeTempDir('ovsr-w2-b5-order-');
  const dbPath = path.join(dir, 'ovsr.sqlite');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(dbPath);
  const rawDb = new DatabaseSync(dbPath);
  try {
    const start = store.startMultiMemberCase({
      requestId: 'w2-b5-order-start',
      instanceId: 'sc-b5-order',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'salon',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'mid-salon blind broadcast priority over long historical public replies',
        startMode: 'sequential',
        salonEnd: 'unanimous',
        members: [
          { id: 'p1', role: 'peer', workerId: 'fake', adapter: 'fake', access: 'read' },
          { id: 'p2', role: 'peer', workerId: 'fake', adapter: 'fake', access: 'read' },
        ],
      },
    });
    const now = new Date().toISOString();
    const bigOld1 = `OLD_PUBLIC_TURN_1_${'A'.repeat(14_500)}`;
    const bigOld2 = `OLD_PUBLIC_TURN_2_${'B'.repeat(14_500)}`;
    const qPub = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at) VALUES (?, 1, 'question', ?, ?, ?)`)
        .run(start.caseId, JSON.stringify(['p1', 'p2']), JSON.stringify({ kind: 'salon_turn', stage: 'salon_turn', round: 1 }), now)
        .lastInsertRowid,
    );
    rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, payload_json, created_at) VALUES (?, 1, 'reply', 'p1', ?, ?, ?)`).run(
      start.caseId,
      qPub,
      JSON.stringify({ stage: 'salon_turn', round: 1, summary: bigOld1, preview: bigOld1 }),
      now,
    );
    rawDb.prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, payload_json, created_at) VALUES (?, 1, 'reply', 'p2', ?, ?, ?)`).run(
      start.caseId,
      qPub,
      JSON.stringify({ stage: 'salon_turn', round: 1, summary: bigOld2, preview: bigOld2 }),
      now,
    );
    const qMid = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at) VALUES (?, 2, 'question', ?, ?, ?)`)
        .run(start.caseId, JSON.stringify(['p1', 'p2']), JSON.stringify({ kind: 'solicit', stage: 'salon_blind', independentReview: true }), now)
        .lastInsertRowid,
    );
    const blindReply = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, payload_json, created_at) VALUES (?, 2, 'reply', 'p1', ?, ?, ?)`)
        .run(
          start.caseId,
          qMid,
          JSON.stringify({
            stage: 'salon_blind',
            text: 'LATEST_BLIND_BROADCAST_PAYLOAD',
            summary: 'LATEST_BLIND_BROADCAST_PAYLOAD',
            preview: 'LATEST_BLIND_BROADCAST_PAYLOAD',
          }),
          now,
        )
        .lastInsertRowid,
    );
    const gatherMid = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, ref_post_id, payload_json, created_at) VALUES (?, 2, 'gather', ?, ?, ?)`)
        .run(start.caseId, qMid, JSON.stringify({ kind: 'gather', solicitPostId: qMid, independentReview: true, incomplete: true, missingMembers: ['p2'], replyPostIds: [blindReply] }), now)
        .lastInsertRowid,
    );
    rawDb.prepare(`UPDATE runs SET input_json = ? WHERE id = ?`).run(
      JSON.stringify({ turnContext: { stage: 'salon_turn', round: 2, broadcastPostId: gatherMid } }),
      start.runIds[0]!,
    );

    const bundle = buildMultiMemberPromptBundle({
      store,
      caseId: start.caseId,
      segment: 1,
      runId: start.runIds[0]!,
      memberId: 'p2',
      brief: 'mid-salon blind broadcast priority over long historical public replies',
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.ok(bundle.rawPrompt.includes('LATEST_BLIND_BROADCAST_PAYLOAD'), '最新广播选中答卷必须优先保底完整保留');
    assert.ok(
      bundle.pendingDeliveryMeta?.deliveredReplyPostIds?.includes(blindReply),
      '最新广播选中答卷 ID 必须完整记入已交付列表',
    );
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
