// tests/integration/w4-rework-p1-4-to-p2-9.test.ts — Wave 4 返工回归（P1-4/P1-5/P1-6/P1-7 与 P2-8/P2-9）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { validateCaseInput } from '@ovsr/mcp';
import {
  createW4ReworkHarness,
  makeTempDir,
  waitUntil,
} from '../support/w4-rework-harness.ts';

test('P1-4：ask_return 冷启返航完整保留原阶段必需工件（rework 评审广播 + salon_turn 真正直接前席，绝不误取 ask_gather）', async () => {
  const dir = makeTempDir('ovsr-w4-p1-4-');
  let reworkAskDone = false;
  let salonAskDone = false;
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.prompt.includes('SCENARIO_REWORK_ASK_RETURN')) {
      if (meta.memberId === 'author' && meta.prompt.includes('stage=implement')) {
        return { reportText: 'IMPL_V1\n\n```ovsr-action\n{"action":"complete"}\n```' };
      }
      if (meta.memberId === 'rev1') {
        return {
          reportText: 'UNIQUE_REVIEW_GATHER_FINDING_999\n\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```',
        };
      }
      if (meta.memberId === 'author' && meta.prompt.includes('stage=rework') && !reworkAskDone) {
        reworkAskDone = true;
        return {
          reportText: '向顾问请教\n\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"确认返工方案细节"}\n```',
        };
      }
      if (meta.memberId === 'adv') {
        return { reportText: 'UNIQUE_ADVISOR_ANSWER_FOR_REWORK_777' };
      }
      return { reportText: 'REWORK_FIXED\n\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```' };
    }

    if (meta.memberId === 'p1') return { reportText: 'UNIQUE_DIRECT_PREV_SPEECH_P1_555' };
    if (meta.memberId === 'p2' && !salonAskDone) {
      salonAskDone = true;
      return {
        reportText: '请教顾问\n\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"核实圆桌约束"}\n```',
      };
    }
    if (meta.memberId === 'adv') return { reportText: 'UNIQUE_ADVISOR_ANSWER_FOR_SALON_888' };
    return { reportText: 'P2_AFTER_RETURN\n\n```ovsr-action\n{"action":"complete"}\n```' };
  });

  try {
    const rl = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p14-rl',
        template: 'review_loop',
        brief: 'SCENARIO_REWORK_ASK_RETURN',
        projectPath: h.repoDir,
        maxReworks: 1,
        maxRuns: 12,
        peerMode: 'end_turn',
        members: [
          { id: 'author', role: 'author', workerId: 'hermes-acp', adapter: 'hermes-acp', access: 'write', canAsk: ['adv'] },
          { id: 'rev1', role: 'reviewer', workerId: 'agy-expert', adapter: 'agy-acp', access: 'read' },
          { id: 'adv', role: 'advisor', workerId: 'agy-expert', adapter: 'agy-acp', access: 'read' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const authorReturnCall = h.calls.find(
      (c) => c.caseId === rl.caseId && c.memberId === 'author' && c.prompt.includes('via=ask_return'),
    )!;
    assert.ok(authorReturnCall, '应发生 rework ask_return 返航调用');
    assert.ok(authorReturnCall.prompt.includes('UNIQUE_REVIEW_GATHER_FINDING_999'), '冷启返航的 rework 必须完整保留当版评审广播 gather');
    assert.ok(authorReturnCall.prompt.includes('UNIQUE_ADVISOR_ANSWER_FOR_REWORK_777'), '冷启返航的 rework 必须完整保留本次 ask_gather 答疑');

    const sl = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p14-salon',
        template: 'salon',
        brief: 'SCENARIO_SALON_ASK_RETURN',
        projectPath: h.repoDir,
        startMode: 'sequential',
        salonEnd: 'explicit',
        peerMode: 'end_turn',
        maxRuns: 10,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'hermes-acp', adapter: 'hermes-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(sl.caseId)?.state === 'waiting');
    const p2ReturnCall = h.calls.find(
      (c) => c.caseId === sl.caseId && c.memberId === 'p2' && c.prompt.includes('via=ask_return'),
    )!;
    assert.ok(p2ReturnCall, '应发生 salon_turn ask_return 返航调用');
    assert.ok(p2ReturnCall.prompt.includes('UNIQUE_DIRECT_PREV_SPEECH_P1_555'), '冷启返航的 salon_turn 必须保留真正直接前席 p1 公开发言');
    assert.ok(p2ReturnCall.prompt.includes('UNIQUE_ADVISOR_ANSWER_FOR_SALON_888'), '冷启返航的 salon_turn 必须保留本次 ask_gather 答疑');
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5：非盲评审续谈中 R1 向白名单 R2 发起 ask_peer，子轮 ask_reply 正常消费公开答卷 refs 与适用非盲指令', async () => {
  const dir = makeTempDir('ovsr-w4-p1-5-');
  let r1Asked = false;
  let publicReplyPostIdToRef = 0;
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.memberId === 'author') {
      return { reportText: 'AUTHOR_IMPL_P15\n\n```ovsr-action\n{"action":"complete"}\n```' };
    }
    if (meta.memberId === 'r1' && meta.prompt.includes('COORD_PUBLIC_DIRECTIVE_P15') && !r1Asked) {
      r1Asked = true;
      return {
        reportText: `向 R2 核对细节\n\n\`\`\`ovsr-action\n${JSON.stringify({
          action: 'ask_peer',
          to: 'r2',
          question: '请核查公开评审要点',
          refs: [`#${publicReplyPostIdToRef}`],
        })}\n\`\`\``,
      };
    }
    if (meta.memberId === 'r2' && meta.prompt.includes('via=ask_reply')) {
      return { reportText: 'R2_ASK_REPLY_ACK' };
    }
    return {
      reportText: `PUBLIC_REVIEW_BODY_${meta.memberId}_UNIQUE_P15\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n\`\`\``,
    };
  });

  try {
    const rl = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p15-start',
        template: 'review_loop',
        brief: 'P1-5 非盲评审续谈 ask_reply 验证',
        projectPath: h.repoDir,
        maxRuns: 14,
        peerMode: 'end_turn',
        members: [
          { id: 'author', role: 'author', workerId: 'agy-expert', adapter: 'agy-acp', access: 'write' },
          { id: 'r1', role: 'reviewer', workerId: 'agy-expert', adapter: 'agy-acp', access: 'read', canAsk: ['r2'] },
          { id: 'r2', role: 'reviewer', workerId: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(rl.caseId)?.state === 'waiting');
    const d1 = h.store.queryCaseDetailAllPosts(rl.caseId, { viewer: 'internal_gather' })!;
    publicReplyPostIdToRef = d1.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r2')!.id;

    const rev1 = h.store.queryCaseStatus(rl.caseId)!.revision;
    await h.service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-p15-cont',
        caseId: rl.caseId,
        expectedRevision: rev1,
        next: 'continue',
        targetMembers: ['r1'],
        message: 'COORD_PUBLIC_DIRECTIVE_P15：请联合 R2 确认接口兼容策略',
        messageScope: 'public',
      },
    });
    await waitUntil(
      () =>
        h.store.queryCaseStatus(rl.caseId)?.state === 'waiting' &&
        h.calls.some((c) => c.memberId === 'r2' && c.prompt.includes('via=ask_reply')),
    );

    const r2AskReplyCall = h.calls.find((c) => c.memberId === 'r2' && c.prompt.includes('via=ask_reply'))!;
    assert.equal(r2AskReplyCall.ephemeral, true, 'ask_reply 仍必须保持独立临时会话');
    assert.ok(r2AskReplyCall.prompt.includes('PUBLIC_REVIEW_BODY_r2_UNIQUE_P15'), '非盲评审续谈中的 ask_reply 必须能正常消费公开答卷 refs');
    assert.ok(r2AskReplyCall.prompt.includes('COORD_PUBLIC_DIRECTIVE_P15'), '非盲评审续谈中的 ask_reply 必须能正常消费适用非盲指令');
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6：未收敛 salon（max_rounds_reached）经 close 闭案后以 { caseId } 引用一律 Fail-Closed 拒收；已收敛再 close 正常放行', async () => {
  const dir = makeTempDir('ovsr-w4-p1-6-');
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.prompt.includes('SALON_UNCONVERGED_CASE')) {
      return { reportText: `UNCONVERGED_SPEECH_${meta.memberId}` };
    }
    return { reportText: `CONVERGED_SPEECH_${meta.memberId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\`` };
  });

  try {
    const unconv = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p16-unconv',
        template: 'salon',
        brief: 'SALON_UNCONVERGED_CASE',
        projectPath: h.repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRounds: 1,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(unconv.caseId)?.state === 'waiting');
    assert.equal(h.store.queryCaseStatus(unconv.caseId)?.reason, 'max_rounds_reached');

    const revU = h.store.queryCaseStatus(unconv.caseId)!.revision;
    await h.service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-p16-unconv-close', caseId: unconv.caseId, expectedRevision: revU },
    });
    assert.equal(h.store.queryCaseStatus(unconv.caseId)?.state, 'closed');

    await assert.rejects(
      () =>
        h.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p16-use-unconv',
            brief: '企图引用未收敛已闭案圆桌',
            adapter: 'agy-acp',
            projectPath: h.repoDir,
            sources: [{ caseId: unconv.caseId }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'source_case_not_converged',
    );

    const conv = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p16-conv',
        template: 'salon',
        brief: 'SALON_CONVERGED_CASE',
        projectPath: h.repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRounds: 2,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(conv.caseId)?.state === 'waiting');
    assert.equal(h.store.queryCaseStatus(conv.caseId)?.reason, 'salon_converged');

    const revC = h.store.queryCaseStatus(conv.caseId)!.revision;
    await h.service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-p16-conv-close', caseId: conv.caseId, expectedRevision: revC },
    });

    const consumer = (await h.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p16-use-conv',
        brief: '消费已收敛已闭案圆桌',
        adapter: 'agy-acp',
        projectPath: h.repoDir,
        sources: [{ caseId: conv.caseId }],
      },
    })) as { runId: string };
    await waitUntil(() => h.store.queryRunStatus(consumer.runId)?.status === 'completed');
    const consumerCall = h.calls.find((c) => c.runId === consumer.runId)!;
    assert.ok(consumerCall.prompt.includes('CONVERGED_SPEECH_p1'));
    assert.ok(consumerCall.prompt.includes('CONVERGED_SPEECH_p2'));
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-7：带 postId 仅具 preview 的必需工件 Fail-Closed 报 required_artifact_missing 且严禁记账', async () => {
  const dir = makeTempDir('ovsr-w4-p1-7-');
  const h = await createW4ReworkHarness(dir, () => ({
    reportText: 'SHOULD_NOT_RUN\n\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
  }));
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(h.dbPath);

  try {
    const now = new Date().toISOString();
    const folded = h.repoDir.replaceAll('\\', '/').toLowerCase();
    const members = [
      { id: 'author', workerId: 'agy-expert', adapter: 'agy-acp', role: 'author', purpose: 'implement', access: 'write' },
      { id: 'rev1', workerId: 'agy-expert', adapter: 'agy-acp', role: 'reviewer', purpose: 'review', access: 'read' },
    ];
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES ('case-p17', 'review_loop', 'p1', ?, 'p17', 'brief', ?, ?, 'waiting', 'review_changes_requested', 2, 1, 6, '{}', 10, 11, ?, ?)`,
    ).run(h.repoDir, JSON.stringify({ protocolVersion: 1, independentReview: true, maxRuns: 10, maxReworks: 2 }), JSON.stringify(members), now, now);
    rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES ('ws-p17', ?, ?, ?, 'direct', NULL, 'case-p17', NULL, '{}', ?, ?)`,
    ).run(`dir:${folded}`, h.repoDir, `dir:${folded}`, now, now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, from_member, payload_json, created_at)
       VALUES (10, 'case-p17', 1, 'delivery', 'author', ?, ?)`,
    ).run(JSON.stringify({ reviewBasis: { kind: 'live' }, effective: true }), now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, to_members_json, ref_post_id, payload_json, created_at)
       VALUES (11, 'case-p17', 1, 'question', '["rev1"]', 10, ?, ?)`,
    ).run(JSON.stringify({ kind: 'solicit', independentReview: true, deliveryPostId: 10 }), now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, payload_json, created_at)
       VALUES (12, 'case-p17', 1, 'reply', 'rev1', 11, ?, ?)`,
    ).run(JSON.stringify({ preview: 'ONLY_TRUNCATED_PREVIEW_NOT_FULL' }), now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
       VALUES (13, 'case-p17', 1, 'gather', 11, ?, ?)`,
    ).run(JSON.stringify({ kind: 'gather', deliveryPostId: 10, replyPostIds: [12] }), now);

    await h.service.handleCall({
      op: 'case',
      input: { action: 'resume', requestId: 'req-p17-rework', caseId: 'case-p17', expectedRevision: 2, next: 'rework' },
    });
    await waitUntil(() => h.store.queryCaseStatus('case-p17')?.state === 'waiting');
    const detail = h.store.queryCaseDetailAllPosts('case-p17', { viewer: 'internal_gather' })!;
    const reworkRun = detail.runs.find((r) => r.memberId === 'author')!;
    assert.equal(reworkRun.status, 'blocked');
    assert.equal(reworkRun.reason, 'required_artifact_missing', '仅具 preview 的必需工件必须 Fail-Closed 报缺档');
    assert.equal(h.calls.length, 0, '严禁将 preview 冒充完整必需工件送往驱动');
    const rd = h.store.queryRunDetail(reworkRun.runId, 'internal_gather')!;
    assert.equal(rd.binding['deliveredReplyPostIds'], undefined, '缺档失败严禁写入 deliveredReplyPostIds');
  } finally {
    rawDb.close();
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-8 & P2-9：single 无 members 入口跨层 sources/config.sourceRunId 互斥校验 + question/note 帖不误拉发问者 report.md', async () => {
  const dir = makeTempDir('ovsr-w4-p2-89-');
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.memberId === 'p1' && meta.prompt.includes('SCENARIO_P29_ASK')) {
      return {
        reportText: 'SECRET_ASKER_REPORT_MUST_NOT_LEAK_P29\n\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"QUESTION_OWN_BODY_ONLY_P29"}\n```',
      };
    }
    if (meta.memberId === 'adv') return { reportText: 'ADV_ANSWER_P29' };
    return { reportText: 'DONE_P29\n\n```ovsr-action\n{"action":"complete"}\n```' };
  });

  try {
    for (const badInput of [
      {
        action: 'start',
        requestId: 'req-p28-mcp-1',
        template: 'single',
        brief: '跨层互斥 1',
        sources: [{ runId: 'run-a' }],
        config: { sourceRunId: 'run-b' },
      },
      {
        action: 'start',
        requestId: 'req-p28-mcp-2',
        template: 'single',
        brief: '跨层互斥 2',
        sourceRunId: 'run-a',
        config: { sources: [{ runId: 'run-b' }] },
      },
      {
        action: 'start',
        requestId: 'req-p28-mcp-3',
        template: 'single',
        brief: '跨层互斥 3',
        sources: [{ runId: 'run-a' }],
        config: { sourceMode: 'changes' },
      },
    ]) {
      assert.throws(
        () =>
          validateCaseInput({
            action: 'open',
            requestId: 'req-p28-v6-open',
            brief: '同层互斥',
            members: [{ id: 'm1', adapter: 'agy-acp' }],
            sources: [{ runId: 'run-a' }],
            sourceRunId: 'run-b',
          }),
        /互斥/,
      );
      await assert.rejects(
        () =>
          h.service.handleCall({
            op: 'case',
            input: { ...badInput, adapter: 'agy-acp', projectPath: h.repoDir },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
    }

    const sl = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p29-salon',
        template: 'salon',
        brief: 'SCENARIO_P29_ASK',
        projectPath: h.repoDir,
        startMode: 'sequential',
        salonEnd: 'explicit',
        peerMode: 'end_turn',
        maxRuns: 8,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(sl.caseId)?.state === 'waiting');

    const slDetail = h.store.queryCaseDetailAllPosts(sl.caseId, { viewer: 'internal_gather' })!;
    const askPost = slDetail.posts.find((p) => p.kind === 'question' && p.payload['kind'] === 'ask')!;
    assert.ok(askPost.sourceRunId, 'ask question 帖应携带发问者 sourceRunId');
    const advReplyPost = slDetail.posts.find((p) => p.kind === 'reply' && p.fromMember === 'adv')!;

    const consumer = (await h.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p29-consume',
        brief: '消费 question 与 reply 帖',
        adapter: 'agy-acp',
        projectPath: h.repoDir,
        sources: [{ postId: askPost.id }, { postId: advReplyPost.id }],
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => h.store.queryRunStatus(consumer.runId)?.status === 'completed');

    const consumerDetail = h.store.queryCaseDetailAllPosts(consumer.caseId, { viewer: 'internal_gather' })!;
    const frozen = consumerDetail.config['resolvedSources'] as Array<{
      artifacts: Array<{ postId: number; bytes: number }>;
    }>;
    assert.equal(
      frozen[0]!.artifacts[0]!.bytes,
      Buffer.byteLength('QUESTION_OWN_BODY_ONLY_P29', 'utf8'),
      'question 帖冻结字节数必须严格等于问题自身正文，而非发问者 report.md',
    );
    const consumerCall = h.calls.find((c) => c.runId === consumer.runId)!;
    assert.ok(consumerCall.prompt.includes('QUESTION_OWN_BODY_ONLY_P29'));
    assert.ok(consumerCall.prompt.includes('ADV_ANSWER_P29'));
    assert.equal(
      consumerCall.prompt.includes('SECRET_ASKER_REPORT_MUST_NOT_LEAK_P29'),
      false,
      '引用 question 帖绝不能误拉发问者的整份 report.md',
    );

    const p1Run = slDetail.runs.find((r) => r.memberId === 'p1')!;
    const cfgOnly = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p28-cfg-only',
        template: 'single',
        brief: '仅通过 config.sourceRunId 传入来源',
        adapter: 'agy-acp',
        projectPath: h.repoDir,
        config: { sourceRunId: p1Run.runId },
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => h.store.queryRunStatus(cfgOnly.runId)?.status === 'completed');
    const cfgOnlyRd = h.store.queryRunDetail(cfgOnly.runId, 'internal_gather')!;
    assert.equal(cfgOnlyRd.input['sourceRunId'], p1Run.runId, 'config.sourceRunId 不得被静默丢弃');

    // V6 case(open) 合法 sourceRunId + sourceMode='changes' 放行，孤立 sourceMode 拒收
    assert.doesNotThrow(() =>
      validateCaseInput({
        action: 'open',
        requestId: 'req-p28-v6-ok-1',
        brief: '合法来源配对',
        members: [{ id: 'm1', adapter: 'agy-acp' }],
        sourceRunId: 'run-a',
        sourceMode: 'changes',
      }),
    );
    assert.throws(() =>
      validateCaseInput({
        action: 'open',
        requestId: 'req-p28-v6-bad-1',
        brief: '孤立 sourceMode',
        members: [{ id: 'm1', adapter: 'agy-acp' }],
        sourceMode: 'changes',
      }),
    );
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6 补充：在途 salon 禁直闭，且未收敛等待 salon 经手动 close(reason="salon_converged") 闭案后严禁冒充已收敛来源展开', async () => {
  const dir = makeTempDir('ovsr-w4-p1-6-spoof-');
  let releaseP2!: () => void;
  const p2Gate = new Promise<void>((resolve) => {
    releaseP2 = resolve;
  });
  let p2Started = false;
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.memberId === 'p2') {
      p2Started = true;
      return {
        delay: p2Gate,
        reportText: `SPEECH_${meta.memberId}\n\n\`\`\`ovsr-action\n{"action":"ask_human","question":"需要人类拍板"}\n\`\`\``,
      };
    }
    return { reportText: `SPEECH_${meta.memberId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\`` };
  });

  try {
    const sl = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p16-spoof-salon',
        template: 'salon',
        brief: '未收敛即手动 close 冒充收敛',
        projectPath: h.repoDir,
        startMode: 'sequential',
        salonEnd: 'unanimous',
        maxRuns: 4,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => p2Started);

    // 在途运行存在时直接 close 必须被 BUSY/case_has_active_runs 拦截（封堵 case-78df606f）
    const revWhileActive = h.store.queryCaseStatus(sl.caseId)!.revision;
    await assert.rejects(
      () =>
        h.service.handleCall({
          op: 'case',
          input: {
            action: 'close',
            requestId: 'req-p16-spoof-close-active',
            caseId: sl.caseId,
            expectedRevision: revWhileActive,
            reason: 'salon_converged',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'case_has_active_runs',
    );

    // p2 结束于 ask_human（未收敛），此时手动 close(reason="salon_converged") 后仍严禁冒充真实收敛
    releaseP2();
    await waitUntil(() => {
      const st = h.store.queryCaseStatus(sl.caseId);
      return st?.activeRunCount === 0 && st.state === 'waiting';
    });

    const revBeforeClose = h.store.queryCaseStatus(sl.caseId)!.revision;
    await h.service.handleCall({
      op: 'case',
      input: {
        action: 'close',
        requestId: 'req-p16-spoof-close',
        caseId: sl.caseId,
        expectedRevision: revBeforeClose,
        reason: 'salon_converged',
      },
    });

    await assert.rejects(
      () =>
        h.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p16-spoof-consume',
            brief: '企图消费伪收敛 salon',
            adapter: 'agy-acp',
            projectPath: h.repoDir,
            sources: [{ caseId: sl.caseId }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'source_case_not_converged',
      '手动 close(reason="salon_converged") 绝不可冒充真实收敛事实放行 { caseId } 展开',
    );
  } finally {
    releaseP2();
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
