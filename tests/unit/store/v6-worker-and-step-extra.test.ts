// tests/unit/store/v6-worker-and-step-extra.test.ts — Wave 1 返工门禁、幂等指纹、盲审记忆键与混合名册 ID 回归（P0#1、P1#2–#4、P1#10、P2#11）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  return {
    cwd: norm,
    cwdRel: '.',
    checkoutRoot: norm,
    checkoutKey: `git:${norm.toLowerCase()}`,
    repoKey: `repo:${norm.toLowerCase()}`,
    gitState: 'git',
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P0#1 / P1#2 / P1#3：verify_loop 借入审校同源门禁、closeCase 禁关 V6 Worker、回合末 ask_peer 拦借入并发重入', async () => {
  const dir = makeTempDir('ovsr-v6-rework1-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);

    const pWrk = store.createWorkerDispatch({
      requestId: 'req-p0-wrk',
      instanceId: 'sc-1',
      projectId: 'proj-r1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '持久专家',
      brief: '初始化',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
    });
    store.commitRunSettlementAndAdvance({
      runId: pWrk.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'ok' },
    });

    // P1#2：closeCase 必须拒绝 V6 Worker（报 INVALID_INPUT/use_retire_for_worker），历史 V5 single 允许正常 closeCase
    assert.throws(
      () => store.closeCase({ requestId: 'req-close-v6-wrk', caseId: pWrk.workerId }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'use_retire_for_worker',
    );
    const legacySingle = store.startCase({
      requestId: 'req-v5-single',
      instanceId: 'sc-1',
      projectId: 'proj-r1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '历史单发',
      brief: 'V5 single',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: 'v5-single-close-ok',
    });
    store.commitRunSettlementAndAdvance({
      runId: legacySingle.runId,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'err',
    });
    assert.equal(
      store.closeCase({ requestId: 'req-v5-single-close', caseId: legacySingle.caseId }).state,
      'closed',
    );

    // P0#1a：verify_loop open 拒绝借入持久 Worker 担任正式 reviewer
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-vl-open-borrowed-rev',
          instanceId: 'sc-1',
          projectId: 'proj-r1',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          brief: '写审禁借入审校',
          policy: 'verify_loop',
          members: [
            { id: 'author', role: 'author', access: 'write', profile: 'codex-gpt', adapter: 'codex-gpt' },
            { id: 'rev_b', role: 'reviewer', borrowWorkerId: pWrk.workerId },
          ],
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'persistent_worker_blind_unsupported',
    );

    // P0#1b：verify_loop 合法建房（借入席作为 advisor），自动盲审共享预留路径与 step addMembers 均同源拦截借入席进盲审
    const vlRoom = store.openV6Room({
      requestId: 'req-vl-open-ok',
      instanceId: 'sc-1',
      projectId: 'proj-r1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '写审+借入顾问',
      policy: 'verify_loop',
      maxRuns: 12,
      members: [
        { id: 'author', role: 'author', access: 'write', profile: 'codex-gpt', adapter: 'codex-gpt' },
        { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'adv', role: 'advisor', borrowWorkerId: pWrk.workerId },
      ],
    });
    assert.throws(
      () =>
        store.settleRunAndAdvanceWithSavepoint({
          runId: vlRoom.runIds[0]!,
          instanceId: 'sc-1',
          status: 'completed',
          delivery: { payload: { text: '实现初稿' } },
          planAdvance: ({ deliveryPostId }) => ({
            reserve: {
              kind: 'solicit',
              stage: 'review',
              independentReview: true,
              setCurrentQ: true,
              deliveryPostId: deliveryPostId!,
              triggerPost: {
                kind: 'question',
                toMembers: ['rev1', 'adv'],
                payload: { kind: 'solicit', stage: 'review', independentReview: true, deliveryPostId },
              },
              runs: [
                { memberId: 'rev1', adapter: 'agy-acp', purpose: 'review', access: 'read' },
                { memberId: 'adv', adapter: 'agy-acp', purpose: 'review', access: 'read' },
              ],
            },
          }),
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'persistent_worker_blind_unsupported',
    );

    store.settleRunAndAdvanceWithSavepoint({
      runId: vlRoom.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { text: '实现初稿' } },
      planAdvance: ({ deliveryPostId }) => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'budget_exhausted',
            anchor: { stage: 'review', deliveryPostId: deliveryPostId!, cycle: 0 },
          }),
        },
      }),
    });
    const pWrk2 = store.createWorkerDispatch({
      requestId: 'req-p0-wrk2',
      instanceId: 'sc-1',
      projectId: 'proj-r1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '持久专家2',
      brief: 'init2',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
    });
    store.commitRunSettlementAndAdvance({
      runId: pWrk2.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'ok' },
    });
    const vlRev = store.queryCaseStatus(vlRoom.caseId)!.revision;
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-vl-step-add-borrowed-rev',
          caseId: vlRoom.caseId,
          expectedRevision: vlRev,
          addMembers: [{ id: 'rev_b2', role: 'reviewer', borrowWorkerId: pWrk2.workerId }],
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'persistent_worker_blind_unsupported',
    );

    // P1#3：回合末 ask_peer 拦借入 Worker 并发重入（session_key/memory_key 均为 NULL），普通内联席保持原并行语义
    const consultRoom = store.openV6Room({
      requestId: 'req-p1-3-consult',
      instanceId: 'sc-1',
      projectId: 'proj-r1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '非盲并行咨询',
      policy: null,
      blind: false,
      maxRuns: 12,
      members: [
        { id: 'm1', profile: 'agy-acp', adapter: 'agy-acp', canAsk: true },
        { id: 'm2', profile: 'agy-acp', adapter: 'agy-acp', canAsk: true },
        { id: 'm3', profile: 'agy-acp', adapter: 'agy-acp', canAsk: true },
        { id: 'adv2', role: 'advisor', borrowWorkerId: pWrk2.workerId },
      ],
    });
    const dConsult = store.queryCaseDetail(consultRoom.caseId, { viewer: 'internal_gather' })!;
    const m1Run = dConsult.runs.find((r) => r.memberId === 'm1')!;
    const m2Run = dConsult.runs.find((r) => r.memberId === 'm2')!;
    const adv2Run = dConsult.runs.find((r) => r.memberId === 'adv2')!;
    assert.equal(store.queryRunDetail(adv2Run.runId, 'internal_gather')!.sessionKey, null);
    assert.equal(store.queryRunDetail(adv2Run.runId, 'internal_gather')!.memoryKey, null);

    // 指向在途借入 Worker adv2 -> SAVEPOINT 回滚，不产生并发双 Run
    const askBorrowedRes = store.settleRunAndAdvanceWithSavepoint({
      runId: m1Run.runId,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'consult',
          triggerPost: {
            kind: 'question',
            fromMember: 'm1',
            toMembers: ['adv2'],
            payload: { kind: 'ask', question: '请确认接口' },
          },
          runs: [
            {
              memberId: 'adv2',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              turnContext: { stage: 'consult', via: 'ask_reply' },
            },
          ],
        },
      }),
    });
    assert.equal(askBorrowedRes.savepointRolledBack, true);
    assert.deepEqual(askBorrowedRes.reservedRunIds, []);

    // 指向在途普通内联席 m3 -> 保持原并行语义放行
    const askInlineRes = store.settleRunAndAdvanceWithSavepoint({
      runId: m2Run.runId,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'consult',
          triggerPost: {
            kind: 'question',
            fromMember: 'm2',
            toMembers: ['m3'],
            payload: { kind: 'ask', question: '普通内联并提问' },
          },
          runs: [
            {
              memberId: 'm3',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              turnContext: { stage: 'consult', via: 'ask_reply' },
            },
          ],
        },
      }),
    });
    assert.equal(askInlineRes.savepointRolledBack, false);
    assert.equal(askInlineRes.reservedRunIds.length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1#4 / P1#10 / P2#11：全字段幂等指纹、盲审禁继承 Hermes memoryKey、混合名册自动 ID 解耦零碰撞', async () => {
  const dir = makeTempDir('ovsr-v6-rework2-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);

    // P1#4a：createWorkerDispatch & continueWorkerDispatch 纳入全部执行影响字段，剥离纯展示字段
    const w1 = store.createWorkerDispatch({
      requestId: 'req-idem-create',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '标题A',
      brief: '分析架构',
      profile: 'hermes-acp',
      adapter: 'hermes-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
      model: 'm-v1',
      entryPaths: ['src/a.ts'],
      scope: ['src'],
      memoryKey: 'hermes-mem:k1',
      memoryScope: 'project',
      sources: [{ kind: 'post', postId: 1 }],
      actorSubject: 'user-a',
      conversationId: 'conv-a',
    });
    const w1Replay = store.createWorkerDispatch({
      requestId: 'req-idem-create',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '标题B（展示变更）',
      brief: '分析架构',
      profile: 'hermes-acp',
      adapter: 'hermes-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
      model: 'm-v1',
      entryPaths: ['src/a.ts'],
      scope: ['src'],
      memoryKey: 'hermes-mem:k1',
      memoryScope: 'project',
      sources: [{ kind: 'post', postId: 1 }],
      actorSubject: 'user-b',
      conversationId: 'conv-b',
    });
    assert.equal(w1Replay.replayed, true);
    assert.equal(w1Replay.workerId, w1.workerId);

    for (const override of [
      { entryPaths: ['src/b.ts'] },
      { sources: [{ kind: 'post' as const, postId: 2 }] },
      { memoryScope: null },
      { scope: ['packages'] },
    ]) {
      assert.throws(
        () =>
          store.createWorkerDispatch({
            requestId: 'req-idem-create',
            instanceId: 'sc-1',
            projectId: 'proj-r2',
            projectRoot: dir,
            frozenCwd: dir,
            workspace: ws,
            title: '标题A',
            brief: '分析架构',
            profile: 'hermes-acp',
            adapter: 'hermes-acp',
            purpose: 'consult',
            access: 'read',
            keep: true,
            model: 'm-v1',
            entryPaths: ['src/a.ts'],
            scope: ['src'],
            memoryKey: 'hermes-mem:k1',
            memoryScope: 'project',
            sources: [{ kind: 'post', postId: 1 }],
            ...override,
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      );
    }

    store.commitRunSettlementAndAdvance({
      runId: w1.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'ok' },
    });

    const w1Follow = store.continueWorkerDispatch({
      requestId: 'req-idem-continue',
      instanceId: 'sc-1',
      workerId: w1.workerId,
      brief: '续问细节',
      frozenCwd: dir,
      workspace: ws,
      entryPaths: ['src/a.ts'],
      sources: [{ kind: 'post', postId: 1 }],
    });
    assert.throws(
      () =>
        store.continueWorkerDispatch({
          requestId: 'req-idem-continue',
          instanceId: 'sc-1',
          workerId: w1.workerId,
          brief: '续问细节',
          frozenCwd: dir,
          workspace: ws,
          entryPaths: ['src/c.ts'],
          sources: [{ kind: 'post', postId: 1 }],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    store.commitRunSettlementAndAdvance({
      runId: w1Follow.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'ok2' },
    });

    // P1#4b：openV6Room 与 stepV6Room 幂等指纹覆盖全部执行影响字段
    const roomIdem = store.openV6Room({
      requestId: 'req-idem-open',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '圆桌A',
      brief: '讨论架构',
      policy: 'round_robin',
      blind: false,
      end: 'unanimous',
      maxRounds: 4,
      entryPaths: ['src/a.ts'],
      members: [
        { id: 'p1', profile: 'agy-acp', adapter: 'agy-acp', model: 'g-v1', canAsk: true, inlinePeer: true },
        { id: 'p2', profile: 'codex-gpt', adapter: 'codex-gpt', model: 'o-v1', canAsk: false },
      ],
    });
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-idem-open',
          instanceId: 'sc-1',
          projectId: 'proj-r2',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          title: '圆桌A',
          brief: '讨论架构',
          policy: 'round_robin',
          blind: false,
          end: 'explicit',
          maxRounds: 4,
          entryPaths: ['src/a.ts'],
          members: [
            { id: 'p1', profile: 'agy-acp', adapter: 'agy-acp', model: 'g-v1', canAsk: true, inlinePeer: true },
            { id: 'p2', profile: 'codex-gpt', adapter: 'codex-gpt', model: 'o-v1', canAsk: false },
          ],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-idem-open',
          instanceId: 'sc-1',
          projectId: 'proj-r2',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          title: '圆桌A',
          brief: '讨论架构',
          policy: 'round_robin',
          blind: false,
          end: 'unanimous',
          maxRounds: 4,
          entryPaths: ['src/a.ts'],
          members: [
            { id: 'p1', profile: 'agy-acp', adapter: 'agy-acp', model: 'g-v2', canAsk: true, inlinePeer: true },
            { id: 'p2', profile: 'codex-gpt', adapter: 'codex-gpt', model: 'o-v1', canAsk: false },
          ],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    store.settleRunAndAdvanceWithSavepoint({
      runId: roomIdem.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'salon_completed',
            anchor: { stage: 'salon_turn' },
          }),
        },
      }),
    });
    const revRR = store.queryCaseStatus(roomIdem.caseId)!.revision;
    const stepAdd = store.stepV6Room({
      requestId: 'req-idem-step',
      caseId: roomIdem.caseId,
      expectedRevision: revRR,
      addMembers: [{ id: 'p3', profile: 'agy-acp', adapter: 'agy-acp', model: 'm-x1', canAsk: ['p1'] }],
      reason: '原因1',
    });
    const stepAddReplay = store.stepV6Room({
      requestId: 'req-idem-step',
      caseId: roomIdem.caseId,
      expectedRevision: revRR,
      addMembers: [{ id: 'p3', profile: 'agy-acp', adapter: 'agy-acp', model: 'm-x1', canAsk: ['p1'] }],
      reason: '原因2（展示字段）',
    });
    assert.equal(stepAddReplay.replayed, true);
    assert.equal(stepAddReplay.revision, stepAdd.revision);
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-idem-step',
          caseId: roomIdem.caseId,
          expectedRevision: revRR,
          addMembers: [{ id: 'p3', profile: 'agy-acp', adapter: 'agy-acp', model: 'm-x2', canAsk: ['p1'] }],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // P1#10：盲审建房与 step 盲审预留绝不继承 Hermes 席位旧 memoryKey（仅接受显式每轮隔离键，否则置 null）
    const blindHermes = store.openV6Room({
      requestId: 'req-blind-hermes-open',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '盲审隔离记忆键',
      policy: null,
      blind: true,
      maxRuns: 10,
      members: [
        { id: 'h1', profile: 'hermes-acp', adapter: 'hermes-acp', memoryKey: 'hermes-mem:seat-old-1' },
        { id: 'h2', profile: 'hermes-acp', adapter: 'hermes-acp', memoryKey: 'hermes-mem:seat-old-2' },
      ],
      memoryKeysByMember: { h2: 'hermes-mem:explicit-run-isolated-2' },
    });
    const bhDetail = store.queryCaseDetail(blindHermes.caseId, { viewer: 'internal_gather' })!;
    assert.equal(
      store.queryRunDetail(bhDetail.runs.find((r) => r.memberId === 'h1')!.runId, 'internal_gather')!.memoryKey,
      null,
    );
    assert.equal(
      store.queryRunDetail(bhDetail.runs.find((r) => r.memberId === 'h2')!.runId, 'internal_gather')!.memoryKey,
      'hermes-mem:explicit-run-isolated-2',
    );
    for (let i = 0; i < blindHermes.runIds.length; i += 1) {
      store.settleRunAndAdvanceWithSavepoint({
        runId: blindHermes.runIds[i]!,
        instanceId: 'sc-1',
        status: 'completed',
        reply: { refPostId: blindHermes.solicitPostId!, payload: { text: `ok-${i}` } },
        planAdvance:
          i === 1
            ? () => ({
                transitionToWaiting: {
                  exitFact: buildProtocolExitFact({
                    class: 'needs_ruling',
                    reason: 'blind_review_pending',
                    anchor: { stage: 'consult', solicitPostId: blindHermes.solicitPostId! },
                  }),
                },
              })
            : undefined,
      });
    }
    const bhRev = store.queryCaseStatus(blindHermes.caseId)!.revision;
    const bhStep2 = store.stepV6Room({
      requestId: 'req-blind-hermes-step2',
      caseId: blindHermes.caseId,
      expectedRevision: bhRev,
      instanceId: 'sc-1',
      publish: true,
      blind: true,
    });
    for (const rid of bhStep2.runIds!) {
      assert.equal(store.queryRunDetail(rid, 'internal_gather')!.memoryKey, null);
    }

    // P2#11：混合名册自动成员 ID 解耦与零碰撞（open 跳过显式 ID，step 跳过借入席 ID 与 removedMemberIds）
    const mixedOpen = store.openV6Room({
      requestId: 'req-p2-11-open',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '混合 ID 建房',
      policy: null,
      blind: false,
      members: [
        { id: 'm1', borrowWorkerId: w1.workerId },
        { id: 'm2', profile: 'agy-acp', adapter: 'agy-acp' },
        { profile: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    assert.deepEqual(
      store.queryCaseDetail(mixedOpen.caseId, { viewer: 'internal_gather' })!.members.map((m) => m['id']),
      ['m1', 'm2', 'm3'],
    );
    for (let i = 0; i < mixedOpen.runIds.length; i += 1) {
      store.settleRunAndAdvanceWithSavepoint({
        runId: mixedOpen.runIds[i]!,
        instanceId: 'sc-1',
        status: 'completed',
        planAdvance:
          i === mixedOpen.runIds.length - 1
            ? () => ({
                transitionToWaiting: {
                  exitFact: buildProtocolExitFact({
                    class: 'converged',
                    reason: 'consult_gathered',
                    anchor: { stage: 'consult', solicitPostId: mixedOpen.solicitPostId! },
                  }),
                },
              })
            : undefined,
      });
    }
    const mixedRev = store.queryCaseStatus(mixedOpen.caseId)!.revision;
    store.stepV6Room({
      requestId: 'req-p2-11-step',
      caseId: mixedOpen.caseId,
      expectedRevision: mixedRev,
      removeMembers: ['m2'],
      addMembers: [{ profile: 'agy-acp', adapter: 'agy-acp' }],
    });
    const mixedAfter = store.queryCaseDetail(mixedOpen.caseId, { viewer: 'internal_gather' })!;
    assert.deepEqual(mixedAfter.members.map((m) => m['id']), ['m1', 'm3', 'm4']);
    assert.equal(mixedAfter.members.find((m) => m['id'] === 'm4')?.['slotIndex'], 3);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
