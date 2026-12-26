// tests/integration/case-large-post-history.test.ts — 跨 500 帖长历史 Case 内部状态机齐卷、沙龙投票、交棒/问询与外部分页守卫回归测试

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  makeFakeMember as mem,
  setupGate3Env,
  waitUntilCondition as waitUntil,
} from '../support/gate3-harness.ts';

async function seedHistoricalNotes(dbPath: string, caseId: string, count: number): Promise<void> {
  const sqlite = await import('node:sqlite');
  const rawDb = new sqlite.DatabaseSync(dbPath);
  try {
    const stmt = rawDb.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, 1, 'note', NULL, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
    );
    rawDb.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 1; i <= count; i += 1) {
        stmt.run(caseId, JSON.stringify({ seq: i, note: 'historical filler' }), '2026-12-25T00:00:00.000Z');
      }
      rawDb.exec('COMMIT');
    } catch (err) {
      rawDb.exec('ROLLBACK');
      throw err;
    }
  } finally {
    rawDb.close();
  }
}

test('跨 500 帖回归 1：盲咨齐卷与外部 case_detail 分页上限契约互不干扰', async () => {
  const { dir, repoDir, store, enqueueForMember, settleRun, startedList, service, cleanup } =
    await setupGate3Env({ prefix: 'ovsr-w4a-blind500-' });
  try {
    // 1. 先跑一轮普通 consult（a1/a2 并行答卷），确保首轮自然停稳，再灌入 520 条历史 note 帖使后续盲审 solicit 位于 #520 之后
    enqueueForMember('a1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'initial consult a1',
        reportText: 'initial a1\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueForMember('a2', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'initial consult a2',
        reportText: 'initial a2\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w4a-blind-start',
        template: 'consult',
        brief: 'over 500 posts blind gather',
        projectPath: repoDir,
        maxRuns: 10,
        members: [mem('a1', 'advisor', 'read'), mem('a2', 'advisor', 'read')],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    await seedHistoricalNotes(path.join(dir, 'overseer-v4.sqlite'), started.caseId, 520);

    // 外部分页契约严守 limit <= 500
    assert.throws(
      () => store.queryCaseDetail(started.caseId, { limit: 501 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    const pagedExternal = store.queryCaseDetail(started.caseId, { limit: 500 });
    assert.equal(pagedExternal?.posts.length, 500);

    // 2. resume(next='review') 在 >520 帖处发起独立盲审双席齐卷
    const revBefore = store.queryCaseStatus(started.caseId)!.revision;
    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-w4a-blind-resume',
        caseId: started.caseId,
        expectedRevision: revBefore,
        next: 'review',
        message: '独立盲审复核',
      },
    })) as { runIds: string[] };
    assert.equal(resumed.runIds.length, 2);

    await waitUntil(() => startedList.length >= 4);
    for (const runId of resumed.runIds) {
      settleRun(runId, {
        status: 'completed',
        summary: `blind reply ${runId}`,
        reportText: `review body ${runId}\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
        endTurnReceived: true,
      });
    }

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const finalStatus = store.queryCaseStatus(started.caseId)!;
    assert.equal(finalStatus.exit?.reason, 'consult_gathered');
    assert.equal(finalStatus.blindReviewPending, false);
    const full = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    assert.ok(full.posts.length > 520);
    assert.ok(full.posts.some((p) => p.kind === 'gather' && p.id > 520));
  } finally {
    await cleanup();
  }
});

test('跨 500 帖回归 2：Salon unanimous 公开轮全票投票位于 #520 之后仍准确收敛', async () => {
  const { dir, repoDir, store, enqueueForMember, service, cleanup } = await setupGate3Env({
    prefix: 'ovsr-w4a-salon500-',
  });
  try {
    // 1. 首轮 s1 提出 ask_human 暂停，灌入 520 条历史帖后恢复，让两席在 #520 之后相继投 complete
    enqueueForMember('s1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'need confirm',
        reportText: 'pause\n```ovsr-action\n{"action":"ask_human","question":"继续沙龙？"}\n```',
        endTurnReceived: true,
      },
    });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w4a-salon-start',
        template: 'salon',
        brief: 'over 500 posts salon convergence',
        projectPath: repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRuns: 10,
        maxRounds: 4,
        members: [mem('s1', 'peer', 'read'), mem('s2', 'peer', 'read')],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    await seedHistoricalNotes(path.join(dir, 'overseer-v4.sqlite'), started.caseId, 520);

    enqueueForMember('s1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 's1 agree',
        reportText: 'agree\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueForMember('s2', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 's2 agree',
        reportText: 'agree\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });

    const revBefore = store.queryCaseStatus(started.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-w4a-salon-resume',
        caseId: started.caseId,
        expectedRevision: revBefore,
        message: '继续并达成共识',
      },
    });

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const status = store.queryCaseStatus(started.caseId)!;
    assert.equal(status.reason, 'salon_converged');
    assert.equal(status.exit?.class, 'converged');
  } finally {
    await cleanup();
  }
});

test('跨 500 帖回归 3：end_turn ask_peer 问询帖位于 #520 之后仍正常回航至原席位完成', async () => {
  const { dir, repoDir, store, startedList, enqueueForMember, service, cleanup } =
    await setupGate3Env({
      prefix: 'ovsr-w4a-ask500-',
    });
  try {
    enqueueForMember('s1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'pause first',
        reportText: 'pause\n```ovsr-action\n{"action":"ask_human","question":"确认范围"}\n```',
        endTurnReceived: true,
      },
    });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w4a-ask-start',
        template: 'salon',
        brief: 'over 500 posts ask_peer return',
        projectPath: repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        peerMode: 'end_turn',
        maxRuns: 10,
        maxRounds: 4,
        members: [
          mem('s1', 'peer', 'read', { canAsk: ['s2'] }),
          mem('s2', 'peer', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    await seedHistoricalNotes(path.join(dir, 'overseer-v4.sqlite'), started.caseId, 520);

    enqueueForMember('s1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'ask s2',
        reportText: 'ask\n```ovsr-action\n{"action":"ask_peer","to":"s2","question":"核对边界"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueForMember('s2', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 's2 answered boundary ok',
        reportText: 'BOUNDARY_OK_FROM_S2\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueForMember('s1', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 's1 final',
        reportText: 'final\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueForMember('s2', {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 's2 converge',
        reportText: 'converge\n```ovsr-action\n{"action":"complete"}\n```',
        endTurnReceived: true,
      },
    });

    const revBefore = store.queryCaseStatus(started.caseId)!.revision;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-w4a-ask-resume',
        caseId: started.caseId,
        expectedRevision: revBefore,
        message: '范围确认，请先问 s2 再结论',
      },
    });

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const status = store.queryCaseStatus(started.caseId)!;
    assert.equal(status.exit?.reason, 'salon_converged');
    const full = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    assert.ok(
      full.posts.some((p) => p.kind === 'gather' && p.payload['kind'] === 'ask_gather' && p.id > 520),
      '必须产出 id > 520 的 ask_gather 帖',
    );
    const s1Runs = startedList.filter((s) => s.ctx.memberId === 's1');
    const askReturnRun = s1Runs[s1Runs.length - 1]!;
    assert.ok(
      (askReturnRun.ctx.rawPrompt ?? '').includes('BOUNDARY_OK_FROM_S2'),
      '跨 500 帖回航提示词必须包含 s2 的真实答复',
    );
  } finally {
    await cleanup();
  }
});
