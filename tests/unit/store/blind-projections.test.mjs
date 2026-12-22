// tests/unit/store/blind-projections.test.mjs — listBoard / getBoardDetail / readArtifact 公开投影矩阵、成员键剥离与 UTF-8 切片安全边界。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { openCaseStore } from '../../../src/store/case-store.mjs';
import { assertNoLeaks, throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('listBoard / getBoardDetail / readArtifact 经由单一盲审可见性过滤器并精确切换 activeRunCount', (t) => {
  const env = createStoreFixture(t, { clockStepMs: 100, autoRecover: true });
  const created = env.store.startCase({
    actor: { subject: 'desktop', conversationId: 'conv-1' },
    input: {
      action: 'start',
      requestId: 'req-blind-1',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '独立盲审测试',
      members: [
        { id: 'author', profile: 'worker' },
        { id: 'rev1', profile: 'worker' },
      ],
    },
    project: { projectId: 'repo', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = created.case.id;

  const qPost = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: null,
    toMembers: ['rev1'],
    payload: { independentReview: true, phase: 'review' },
  });
  const revRun = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qPost.id,
    runs: [{ memberId: 'rev1', purpose: 'review', access: 'read', adapter: 'agy-acp' }],
    instanceId: env.instanceId,
  }).runs[0];

  assert.equal(env.store.listBoard({ scope: 'all' }).cases[0].activeRunCount, 1);
  assert.equal(env.store.listCases({ projection: 'compact' }).cases[0].activeRunCount, 1);
  assert.equal(env.store.getCase(caseId).activeRunCount, 1);

  const runDir = path.join(env.runsDir, revRun.id);
  fs.mkdirSync(runDir, { recursive: true });
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportPath, '绝密盲审意见：发现严重问题 XYZ', 'utf8');

  env.store.settleRun({
    runId: revRun.id,
    instanceId: env.instanceId,
    status: 'completed',
    result: {
      preview: '绝密预览 XYZ',
      reportPreview: '绝密报告预览 XYZ',
      reportPath,
    },
    replyPost: {
      fromMember: 'rev1',
      refPostId: qPost.id,
      payload: { text: '绝密盲审正文 XYZ', body: '绝密盲审正文 XYZ' },
    },
  });

  // 齐卷 broadcast 前：全部外部视图一律遮蔽
  const boardBefore = env.store.listBoard({ scope: 'all' });
  const maskedRun = boardBefore.runs.find((r) => r.id === revRun.id);
  assert.equal(maskedRun.blindPending, true);
  assert.equal(maskedRun.preview, null);
  assert.equal(maskedRun.reportPreview, null);
  assert.equal(maskedRun.reportTruncated, false);
  assert.equal(maskedRun.hasReport, false);
  assert.equal(maskedRun.canOpenScene, false);
  assert.equal(maskedRun.hasScene, false);
  assert.equal(maskedRun.reportPath, null);
  assert.equal(boardBefore.cases[0].blindReviewPending, true);
  assert.equal(boardBefore.cases[0].activeRunCount, 0);
  assert.equal(env.store.getCase(caseId).activeRunCount, 0);

  const detailRunBefore = env.store.getBoardDetail({ runId: revRun.id });
  assert.equal(detailRunBefore.blindPending, true);
  assert.equal(detailRunBefore.preview, null);
  assert.equal(detailRunBefore.reportPreview, null);
  assert.equal(detailRunBefore.reportTruncated, false);
  assert.equal(detailRunBefore.hasReport, false);
  assert.equal(detailRunBefore.canOpenScene, false);

  const detailCaseBefore = env.store.getBoardDetail({ caseId });
  const maskedReply = detailCaseBefore.posts.find((p) => p.kind === 'reply');
  assert.equal(maskedReply.blindPending, true);
  assertNoLeaks(maskedReply, ['绝密'], 'getBoardDetail(caseId) 未公开 reply');

  const artRunBefore = env.store.readArtifact({ runId: revRun.id, kind: 'report' });
  assert.equal(artRunBefore.blindPending, true);
  assert.equal(artRunBefore.content, null);

  const artPostBefore = env.store.readArtifact({ postId: maskedReply.id, kind: 'report' });
  assert.equal(artPostBefore.blindPending, true);
  assert.equal(artPostBefore.content, null);

  // 齐卷 broadcast 后：解锁全部字段与正文
  env.store.posts.appendBroadcast({
    caseId,
    segment: 1,
    refPostId: qPost.id,
    toMembers: ['author'],
    payload: { kind: 'gather' },
  });

  const boardAfter = env.store.listBoard({ scope: 'all' });
  const unmaskedRun = boardAfter.runs.find((r) => r.id === revRun.id);
  assert.equal(unmaskedRun.preview, '绝密预览 XYZ');
  assert.equal(unmaskedRun.reportPreview, '绝密报告预览 XYZ');
  assert.equal(unmaskedRun.hasReport, true);
  assert.equal(unmaskedRun.canStop, false);
  assert.equal(unmaskedRun.canOpenScene, true);

  const detailRunAfter = env.store.getBoardDetail({ runId: revRun.id });
  assert.equal(detailRunAfter.hasReport, true);
  assert.equal(detailRunAfter.reportPreview, '绝密报告预览 XYZ');
  assert.equal(detailRunAfter.reportTruncated, true);
  assert.equal(detailRunAfter.canOpenScene, true);
  assert.ok(detailRunAfter.reportBytes > Buffer.byteLength('绝密报告预览 XYZ', 'utf8'));

  const artAfter = env.store.readArtifact({ runId: revRun.id, kind: 'report' });
  assert.equal(artAfter.blindPending, false);
  assert.ok(artAfter.content.includes('绝密盲审意见'));
});

test('外部投影一律剥离动态 sessionKey / memoryKey / threadId，internal_gather 保留', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-strip' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-strip-1',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '盲审成员键剥离',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'gpt-expert' },
        { id: 'r2', role: 'reviewer', profile: 'worker' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const qBlind = env.store.posts.appendSolicit({
    caseId: c.receipt.caseId,
    segment: 1,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true },
  });
  const rsvBlind = env.store.reserveRuns({
    caseId: c.receipt.caseId,
    triggerPostId: qBlind.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    instanceId: 'inst-strip',
  });
  env.store.applyRunEvent({
    runId: rsvBlind.runs[0].id,
    instanceId: 'inst-strip',
    // 显式 ephemeral:false（如服务端 ephemeral_unsupported 降级持久）才派生 codex-thread 锁键；验证外部视图仍彻底剥离
    event: { type: 'bound', binding: { threadId: 'thr-blind-secret-xyz', ephemeral: false }, memoryKey: 'hermes:case:secret-xyz' },
  });

  const internalMember = env.store
    .getCase(c.receipt.caseId, { viewer: 'internal_gather' })
    .members.find((m) => m.id === 'r1');
  assert.equal(internalMember.sessionKey, 'codex-thread:thr-blind-secret-xyz');
  assert.equal(internalMember.memoryKey, 'hermes:case:secret-xyz');

  for (const viewObj of [
    env.store.getCase(c.receipt.caseId),
    env.store.listCases().cases.find((item) => item.id === c.receipt.caseId),
    env.store.listBoard().cases.find((item) => item.id === c.receipt.caseId),
    env.store.getBoardDetail({ caseId: c.receipt.caseId }),
  ]) {
    assertNoLeaks(viewObj, ['thr-blind-secret-xyz', 'hermes:case:secret-xyz'], '外部投影');
    const viewMember = viewObj.members.find((m) => m.id === 'r1');
    assert.equal(viewMember.sessionKey, undefined);
    assert.equal(viewMember.memoryKey, undefined);
  }
});

test('readArtifact UTF-8 多字节安全切片、缺失 diffPath 不回落正文、越界路径拒绝 INVALID_INPUT', (t) => {
  const env = createStoreFixture(t, { clockStepMs: 100, autoRecover: true });
  const created = env.store.startCase({
    input: {
      requestId: 'req-utf8-1',
      purpose: 'implement',
      profile: 'worker',
      projectPath: env.projRoot,
      prompt: 'UTF-8 测试',
    },
    kind: 'dispatch',
    project: { projectId: 'repo', root: env.projRoot },
  });
  const runId = created.runs[0].id;
  const runDir = path.join(env.runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const reportPath = path.join(runDir, 'report.md');
  const text = '你好世界🚀测试文本';
  fs.writeFileSync(reportPath, text, 'utf8');
  env.store.settleRun({
    runId,
    instanceId: env.instanceId,
    status: 'completed',
    result: { reportPath },
  });
  env.store.controlCase({
    input: {
      action: 'close',
      requestId: 'req-utf8-close-1',
      caseId: created.case.id,
      expectedRevision: created.case.revision,
    },
  });

  const parts = [];
  let offset = 0;
  while (true) {
    const slice = env.store.readArtifact({ runId, kind: 'report', offset, limit: 5 });
    parts.push(slice.content);
    if (!slice.hasMore) break;
    offset = slice.nextOffset;
  }
  assert.equal(parts.join(''), text);

  // 缺失 diffPath 时 kind='diff' 返回空切片，不得回落正文；kind='report' 仍允许回落正文
  const inlineCase = env.store.startCase({
    actor: { subject: 'desktop', conversationId: 'conv-diff' },
    input: {
      action: 'start',
      requestId: 'req-diff-inline',
      template: 'single',
      projectPath: env.projRoot,
      brief: 'diff 缺失不回落正文',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'repo', root: env.projRoot },
  });
  const replyRes = env.store.settleRun({
    runId: inlineCase.runs[0].id,
    instanceId: env.instanceId,
    status: 'completed',
    result: { preview: '正文预览' },
    replyPost: { fromMember: 'm1', payload: { body: '这是报告正文，不是 diff' } },
  });
  const diffEmpty = env.store.readArtifact({ postId: replyRes.post.id, kind: 'diff' });
  assert.equal(diffEmpty.content, '');
  assert.equal(diffEmpty.totalBytes, 0);
  assert.equal(diffEmpty.hasMore, false);
  assert.equal(diffEmpty.nextOffset, null);
  assert.equal(env.store.readArtifact({ postId: replyRes.post.id, kind: 'report' }).content, '这是报告正文，不是 diff');

  // 伪造越界路径必须拒绝 INVALID_INPUT
  const createdBad = env.store.startCase({
    input: {
      requestId: 'req-utf8-bad',
      purpose: 'implement',
      profile: 'worker',
      projectPath: env.projRoot,
      prompt: '越界测试',
    },
    kind: 'dispatch',
    project: { projectId: 'repo', root: env.projRoot },
  });
  const secretFile = path.join(env.tmpDir, 'secret.md');
  fs.writeFileSync(secretFile, 'SECRET', 'utf8');
  env.store.settleRun({
    runId: createdBad.runs[0].id,
    instanceId: env.instanceId,
    status: 'completed',
    result: { reportPath: secretFile },
  });
  throwsContractError(
    () => env.store.readArtifact({ runId: createdBad.runs[0].id, kind: 'report' }),
    ERROR_CODES.INVALID_INPUT,
  );
});

test('getBoardDetail 查无记录诚实抛出 NOT_FOUND', (t) => {
  const env = createStoreFixture(t, { autoRecover: true });
  throwsContractError(
    () => env.store.getBoardDetail({ runId: 'run-missing' }),
    ERROR_CODES.NOT_FOUND,
  );
});

function withSqliteQuerySpy(t, fn) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  const origPrepare = sqlite.DatabaseSync.prototype.prepare;
  let recording = false;
  const queries = [];
  sqlite.DatabaseSync.prototype.prepare = function patchedPrepare(sql, ...rest) {
    const stmt = origPrepare.call(this, sql, ...rest);
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = (...args) => {
      const rows = origAll(...args);
      if (recording) queries.push({ sql: String(sql), method: 'all', rowCount: rows.length });
      return rows;
    };
    stmt.get = (...args) => {
      const row = origGet(...args);
      if (recording) queries.push({ sql: String(sql), method: 'get', rowCount: row ? 1 : 0 });
      return row;
    };
    return stmt;
  };
  t.after(() => {
    sqlite.DatabaseSync.prototype.prepare = origPrepare;
  });
  return fn({
    capture(run) {
      queries.length = 0;
      recording = true;
      try {
        return { result: run(), queries: [...queries] };
      } finally {
        recording = false;
      }
    },
  });
}

test('getCaseStatus 在 51 回合零活跃 Run 沙龙下不读取历史帖子与终态 Run，且未公开盲审语义与 getCase 一致', (t) => {
  withSqliteQuerySpy(t, ({ capture }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-status-spy-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const projRoot = path.join(tmpDir, 'proj');
    fs.mkdirSync(projRoot, { recursive: true });
    const store = openCaseStore({ dbPath: ':memory:', runsDir: path.join(tmpDir, 'runs'), instanceId: 'inst-spy' });
    t.after(() => store.close());

    const created = store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-salon-51',
        template: 'salon',
        maxRuns: 64,
        projectPath: projRoot,
        brief: '51 回合沙龙轻量轮询验证',
        members: [
          { id: 'm1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'm2', role: 'advisor', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'salon-51', root: projRoot },
      initialRuns: [],
    });
    const caseId = created.receipt.caseId;

    // 1) 首轮独立盲审完成并已广播公开，其后累计 50 个非盲审回合（共 51 轮 Run，102 条业务帖）
    const qBlind = store.posts.appendSolicit({
      caseId,
      segment: 1,
      toMembers: ['m1'],
      payload: { independentReview: true, phase: 'salon_blind', round: 1 },
    });
    const rBlind = store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: qBlind.id,
      runs: [{ memberId: 'm1', purpose: 'research', access: 'read' }],
      instanceId: 'inst-spy',
    }).runs[0];
    store.settleRun({
      runId: rBlind.id,
      instanceId: 'inst-spy',
      status: 'completed',
      replyPost: { fromMember: 'm1', payload: { body: 'round-1' } },
    });
    store.publishBroadcast({ caseId, segment: 1, refPostId: qBlind.id, payload: { replies: [{ fromMember: 'm1' }] } });

    for (let i = 2; i <= 51; i += 1) {
      const q = store.posts.appendSolicit({
        caseId,
        segment: 1,
        toMembers: ['m2'],
        payload: { independentReview: false, phase: 'salon_turn', round: i },
      });
      const r = store.reserveRuns({
        caseId,
        segment: 1,
        triggerPostId: q.id,
        runs: [{ memberId: 'm2', purpose: 'research', access: 'read' }],
        instanceId: 'inst-spy',
      }).runs[0];
      store.settleRun({
        runId: r.id,
        instanceId: 'inst-spy',
        status: 'completed',
        replyPost: { fromMember: 'm2', payload: { body: `round-${i}` } },
      });
    }

    const fullIdle = store.getCase(caseId);
    const { result: slimIdle, queries: idleQueries } = capture(() => store.getCaseStatus(caseId));
    assert.equal(slimIdle.blindReviewPending, false);
    assert.deepEqual(slimIdle.blockingBlind, fullIdle.blockingBlind);
    assert.deepEqual(slimIdle.unresolvedRunIds, fullIdle.unresolvedRunIds);
    assert.equal(slimIdle.activeRunCount, 0);
    assert.deepEqual(slimIdle.exit, fullIdle.exit);
    assert.equal(idleQueries.every((q) => q.rowCount <= 1), true, JSON.stringify(idleQueries));
    assert.equal(
      idleQueries.some((q) => /FROM posts\s+WHERE case_id = \? AND kind IN/i.test(q.sql)),
      false,
      JSON.stringify(idleQueries),
    );
    assert.equal(
      idleQueries.some((q) => /FROM runs WHERE case_id = \?$/i.test(q.sql)),
      false,
      JSON.stringify(idleQueries),
    );

    // 2) 未公开盲审 + 衍生 ask 在途子 Run：必须精确识别 blockingBlind 并屏蔽两个在途 Run
    const qOpenBlind = store.posts.appendSolicit({
      caseId,
      segment: 1,
      toMembers: ['m1'],
      payload: { independentReview: true, phase: 'salon_blind', round: 52 },
    });
    const rOpenBlind = store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: qOpenBlind.id,
      runs: [{ memberId: 'm1', purpose: 'research', access: 'read' }],
      instanceId: 'inst-spy',
    }).runs[0];
    store.applyRunEvent({ runId: rOpenBlind.id, instanceId: 'inst-spy', event: { type: 'started', activityText: 'SECRET_BLIND_1' } });
    const askPost = store.posts.appendRunPost({
      caseId,
      segment: 1,
      kind: 'ask',
      fromMember: 'm1',
      toMembers: ['m2'],
      sourceRunId: rOpenBlind.id,
      payload: { question: 'secret ask' },
    }).post;
    const rAskChild = store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: askPost.id,
      runs: [{ memberId: 'm2', purpose: 'research', access: 'read' }],
      instanceId: 'inst-spy',
    }).runs[0];
    store.applyRunEvent({ runId: rAskChild.id, instanceId: 'inst-spy', event: { type: 'started', activityText: 'SECRET_ASK_CHILD' } });

    const fullBlind = store.getCase(caseId);
    const slimBlind = store.getCaseStatus(caseId);
    assert.equal(slimBlind.blindReviewPending, true);
    assert.deepEqual(slimBlind.blockingBlind, fullBlind.blockingBlind);
    assert.equal(slimBlind.activeRunCount, fullBlind.activeRunCount);
    assert.equal(slimBlind.runs.length, 2);
    assert.equal(slimBlind.runs.every((r) => r.hidden === true && r.blindPending === true && r.activityText === null), true);
    assert.equal(JSON.stringify(slimBlind).includes('SECRET_BLIND_1'), false);
    assert.equal(JSON.stringify(slimBlind).includes('SECRET_ASK_CHILD'), false);
  });
});

test('TD-P0-9：listBoard/getBoardDetail 复用 isEphemeralRun（starting 态不亮 hasScene、临时轮剥离 threadId、ephemeral_unsupported 保留真实 threadId）', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-eph-proj' });

  // 1) starting 态 input.ephemeral === true：尚未 bound 时即不亮 hasScene / canOpenScene
  const cEph = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-eph-board-1',
      template: 'single',
      ephemeral: true,
      projectPath: env.projRoot,
      brief: '临时模式看板投影',
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const ephRunId = cEph.receipt.runId;
  const startingBoardRun = env.store.listBoard({ scope: 'all' }).runs.find((r) => r.runId === ephRunId);
  assert.equal(startingBoardRun.ephemeral, true);
  assert.equal(startingBoardRun.hasScene, false);
  assert.equal(startingBoardRun.canOpenScene, false);
  assert.equal(startingBoardRun.threadId, undefined);

  // 2) bound 后携带临时 threadId：看板列表与详情均剥离顶层与 binding.threadId，不亮 hasScene
  env.store.applyRunEvent({
    runId: ephRunId,
    instanceId: 'inst-eph-proj',
    event: { type: 'bound', binding: { threadId: 'thr-eph-hidden-1', ephemeral: true } },
  });
  const boundBoardRun = env.store.listBoard({ scope: 'all' }).runs.find((r) => r.runId === ephRunId);
  const boundBoardDetail = env.store.getBoardDetail({ runId: ephRunId });
  const boundCaseDetail = env.store.getBoardDetail({ caseId: cEph.receipt.caseId });
  assert.equal(boundBoardRun.ephemeral, true);
  assert.equal(boundBoardRun.hasScene, false);
  assert.equal(boundBoardRun.threadId, undefined);
  assert.equal(boundBoardRun.binding?.threadId, undefined);
  assert.equal(boundBoardDetail.ephemeral, true);
  assert.equal(boundBoardDetail.hasScene, false);
  assert.equal(boundBoardDetail.threadId, undefined);
  assert.equal(boundBoardDetail.binding?.threadId, undefined);
  assert.equal(boundCaseDetail.runs[0].ephemeral, true);
  assert.equal(boundCaseDetail.runs[0].threadId, undefined);
  assert.equal(boundCaseDetail.runs[0].binding?.threadId, undefined, 'board_detail({ caseId }) 必须共享临时线程剥离规则');

  // 3) ephemeral_unsupported（input.ephemeral === true 且 binding.ephemeral === false）：正确保留真实 threadId 与 hasScene
  const cDeg = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-eph-board-2',
      template: 'single',
      ephemeral: true,
      projectPath: env.projRoot,
      brief: '服务端降级持久线程',
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  env.store.settleRun({
    runId: cDeg.receipt.runId,
    instanceId: 'inst-eph-proj',
    status: 'failed',
    reason: 'ephemeral_unsupported',
    bindingPatch: { threadId: 'thr-degraded-keep-1', ephemeral: false },
  });
  const degBoardRun = env.store.listBoard({ scope: 'all' }).runs.find((r) => r.runId === cDeg.receipt.runId);
  const degBoardDetail = env.store.getBoardDetail({ runId: cDeg.receipt.runId });
  const degCaseDetail = env.store.getBoardDetail({ caseId: cDeg.receipt.caseId });
  assert.equal(degBoardRun.ephemeral, undefined);
  assert.equal(degBoardRun.hasScene, true);
  assert.equal(degBoardRun.threadId, 'thr-degraded-keep-1');
  assert.equal(degBoardDetail.hasScene, true);
  assert.equal(degBoardDetail.threadId, 'thr-degraded-keep-1');
  assert.equal(degBoardDetail.binding?.threadId, 'thr-degraded-keep-1');
  assert.equal(degCaseDetail.runs[0].binding?.threadId, 'thr-degraded-keep-1');
});
