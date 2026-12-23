// tests/unit/store/visibility.test.mjs — 盲审一问多答去重、齐卷广播、传递闭包、轮内 ask、盲审三态与迟到 delivery 保护。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import {
  loadCaseStatusVisibilityContext,
  projectPostForVisibility,
  projectRunForVisibility,
} from '../../../src/store/visibility.mjs';
import { assertBlindPendingHidden, throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('盲审一问多答：同 Run ask+delivery 共存、重复 reply/broadcast 去重，齐卷前屏蔽读视图与 close.reviewId', (t) => {
  const env = createStoreFixture(t);
  const start = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-rl-1',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '独立盲审流程',
      members: [
        { id: 'author', profile: 'worker' },
        { id: 'r1', profile: 'gpt-expert' },
        { id: 'r2', profile: 'custom-hermes', adapter: 'hermes-acp' },
      ],
    },
    project: { projectId: 'proj-repo', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = start.receipt.caseId;

  const qPost = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: 'coordinator',
    toMembers: ['r1', 'r2'],
    payload: { question: '请盲审 V1 补丁', independentReview: true },
  });
  const reserved = env.store.reserveRuns({
    caseId,
    triggerPostId: qPost.id,
    runs: [
      { memberId: 'r1', purpose: 'review', access: 'read' },
      { memberId: 'r2', purpose: 'review', access: 'read' },
    ],
  });
  const [runR1, runR2] = reserved.runs;

  const r1Dir = path.join(env.runsDir, runR1.id);
  fs.mkdirSync(r1Dir, { recursive: true });
  const r1ReportPath = path.join(r1Dir, 'report.md');
  fs.writeFileSync(r1ReportPath, '绝密盲审意见 R1：发现并发竞态 Bug。\n', 'utf8');

  // 同一 Run 的 ask 按 (source_run_id, kind) 去重
  const askPostRes = env.store.posts.appendRunPost({
    caseId,
    segment: 1,
    kind: 'ask',
    fromMember: 'r1',
    toMembers: ['r2'],
    refPostId: qPost.id,
    sourceRunId: runR1.id,
    payload: { question: '临时询问正文不应泄露' },
  });
  assert.equal(askPostRes.created, true);
  const dupAskRes = env.store.posts.appendRunPost({
    caseId,
    segment: 1,
    kind: 'ask',
    fromMember: 'r1',
    toMembers: ['r2'],
    refPostId: qPost.id,
    sourceRunId: runR1.id,
    payload: { question: '第二次 ask 应被忽略' },
  });
  assert.equal(dupAskRes.created, false);
  assert.equal(dupAskRes.duplicate, true);
  assert.equal(dupAskRes.post.id, askPostRes.post.id);

  // 结算 r1 并重复 appendReply 验证按 (ref_post_id, from_member) 去重
  const settleR1 = env.store.settleRun({
    runId: runR1.id,
    status: 'completed',
    reason: 'completed',
    activityText: '发现秘密漏洞结论',
    result: {
      preview: 'R1 秘密预览',
      reportPreview: 'R1 秘密报告预览',
      reportPath: r1ReportPath,
    },
    replyPost: {
      fromMember: 'r1',
      refPostId: qPost.id,
      payload: { body: 'R1 完整秘密答卷', preview: 'R1 秘密预览', reportPath: r1ReportPath },
    },
  });
  assert.equal(settleR1.postCreated, true);
  const replyR1Id = settleR1.post.id;

  const dupReply = env.store.posts.appendReply({
    caseId,
    segment: 1,
    fromMember: 'r1',
    refPostId: qPost.id,
    payload: { body: '篡改的第二份 R1 答卷' },
  });
  assert.equal(dupReply.created, false);
  assert.equal(dupReply.duplicate, true);
  assert.equal(dupReply.post.id, replyR1Id);

  // 齐卷广播前：getRun / listRuns / getCase / readArtifact 全部屏蔽且禁止作为 close.reviewId
  const hiddenRun = env.store.getRun(runR1.id);
  assert.equal(hiddenRun.blindPending, true);
  assert.equal(hiddenRun.preview, null);
  assert.equal(hiddenRun.reportPreview, null);
  assert.equal(hiddenRun.reportPath, null);
  assert.equal(hiddenRun.result, null);
  assert.doesNotMatch(hiddenRun.activityText, /秘密/);

  assert.equal(env.store.listRuns({ caseId }).runs.find((r) => r.id === runR1.id).preview, null);

  const hiddenCase = env.store.getCase(caseId);
  assert.equal(hiddenCase.blindReviewPending, true);
  const hiddenReplyInCase = hiddenCase.posts.find((p) => p.id === replyR1Id);
  assertBlindPendingHidden(hiddenReplyInCase, ['R1 完整秘密答卷', 'R1 秘密预览', r1ReportPath]);

  const blockedArtRun = env.store.readArtifact({ runId: runR1.id, kind: 'report' });
  assertBlindPendingHidden(blockedArtRun, ['绝密盲审意见']);
  assert.equal(blockedArtRun.blindPending, true);
  assert.equal(blockedArtRun.content, null);
  assert.equal(blockedArtRun.totalBytes, null);

  const blockedArtPost = env.store.readArtifact({ postId: replyR1Id, kind: 'report' });
  assertBlindPendingHidden(blockedArtPost, ['绝密盲审意见', 'R1 完整秘密答卷']);
  assert.equal(blockedArtPost.content, null);

  for (const [reqId, reviewId] of [['rq-bad-close-1', replyR1Id], ['rq-bad-close-2', runR1.id]]) {
    throwsContractError(
      () => env.store.controlCase({
        input: { action: 'close', requestId: reqId, caseId, expectedRevision: 1, reviewId },
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }

  // 同一 Run 再写 delivery 与 ask 共存
  const delivRes = env.store.posts.appendRunPost({
    caseId,
    segment: 1,
    kind: 'delivery',
    fromMember: 'r1',
    sourceRunId: runR1.id,
    payload: { summary: '补充交付说明' },
  });
  assert.equal(delivRes.created, true);

  // r2 交卷并齐卷广播（重复广播去重）
  env.store.posts.appendReply({
    caseId,
    segment: 1,
    fromMember: 'r2',
    refPostId: qPost.id,
    sourceRunId: runR2.id,
    payload: { body: 'R2 答卷' },
  });
  const b1 = env.store.posts.appendBroadcast({
    caseId,
    segment: 1,
    refPostId: qPost.id,
    toMembers: ['author', 'r1', 'r2'],
    payload: { summary: '齐卷公开 R1 与 R2' },
  });
  assert.equal(b1.created, true);
  const b2 = env.store.posts.appendBroadcast({
    caseId,
    segment: 1,
    refPostId: qPost.id,
    payload: { summary: '重复广播应去重' },
  });
  assert.equal(b2.created, false);
  assert.equal(b2.duplicate, true);
  assert.equal(b2.post.id, b1.post.id);

  // 广播后全面公开并允许凭公开 reviewId 结案
  const visibleRun = env.store.getRun(runR1.id);
  assert.equal(visibleRun.hidden, undefined);
  assert.equal(visibleRun.preview, 'R1 秘密预览');
  const visibleArt = env.store.readArtifact({ runId: runR1.id, kind: 'report' });
  assert.equal(visibleArt.hidden, false);
  assert.match(visibleArt.content, /绝密盲审意见 R1/);

  const closed = env.store.controlCase({
    input: { action: 'close', requestId: 'rq-ok-close', caseId, expectedRevision: 1, acceptVersion: delivRes.post.id, reviewId: runR1.id },
  });
  assert.equal(closed.receipt.state, 'closed');
  assert.equal(closed.case.currentV, delivRes.post.id);
});

test('盲审传递闭包：ask 子 Run、子 reply 与返航 Run 在未公开前由 store.posts 默认 viewer 屏蔽', (t) => {
  const env = createStoreFixture(t);
  const start = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-blind-tc',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '盲审传递闭包测试',
      members: [
        { id: 'author', profile: 'worker', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'r1', profile: 'gpt-expert', role: 'reviewer' },
        { id: 'helper', profile: 'custom-hermes', adapter: 'hermes-acp', role: 'advisor' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = start.receipt.caseId;
  const qPost = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: 'coordinator',
    toMembers: ['r1'],
    payload: { question: '盲审主问', independentReview: true },
  });
  const r1 = env.store.reserveRuns({
    caseId,
    triggerPostId: qPost.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
  }).runs[0];
  const askPost = env.store.posts.appendRunPost({
    caseId,
    segment: 1,
    kind: 'ask',
    fromMember: 'r1',
    toMembers: ['helper'],
    refPostId: qPost.id,
    sourceRunId: r1.id,
    payload: { question: 'SECRET_ASK_QUESTION' },
  }).post;
  const childRun = env.store.reserveRuns({
    caseId,
    triggerPostId: askPost.id,
    runs: [{ memberId: 'helper', purpose: 'research', access: 'read' }],
  }).runs[0];
  const childReply = env.store.settleRun({
    runId: childRun.id,
    status: 'completed',
    result: { preview: 'SECRET_CHILD_PREVIEW' },
    replyPost: { fromMember: 'helper', refPostId: askPost.id, payload: { body: 'SECRET_CHILD_REPLY' } },
  }).post;
  const retSolicit = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: 'helper',
    toMembers: ['r1'],
    refPostId: askPost.id,
    payload: { returnFromAsk: askPost.id, text: 'SECRET_RETURN_SOLICIT' },
  });
  const retRun = env.store.reserveRuns({
    caseId,
    triggerPostId: retSolicit.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
  }).runs[0];
  env.store.settleRun({
    runId: retRun.id,
    status: 'completed',
    result: { preview: 'SECRET_RETURN_PREVIEW' },
  });

  assertBlindPendingHidden(env.store.posts.getPostById(askPost.id), ['SECRET_ASK_QUESTION']);
  assert.equal(env.store.posts.getPostById(askPost.id).payload.question, undefined);
  assertBlindPendingHidden(env.store.posts.getPostById(childReply.id), ['SECRET_CHILD_REPLY']);
  assertBlindPendingHidden(env.store.posts.getPostById(retSolicit.id), ['SECRET_RETURN_SOLICIT']);
  assert.equal(env.store.posts.listPostsByCase(caseId).find((p) => p.id === childReply.id).hidden, true);
  assert.equal(env.store.posts.listRepliesForSolicit(askPost.id)[0].hidden, true);
  assert.equal(env.store.getRun(childRun.id).preview, null);
  assert.equal(env.store.getRun(childRun.id).blindPending, true);
  assert.equal(env.store.getRun(retRun.id).preview, null);
  assert.equal(env.store.getRun(retRun.id).blindPending, true);

  assert.equal(env.store.posts.getPostById(childReply.id, { viewer: 'internal_gather' }).payload.body, 'SECRET_CHILD_REPLY');
  assert.equal(
    env.store.posts.listPostsByCase(caseId, { viewer: 'internal_gather' }).find((p) => p.id === askPost.id).payload.question,
    'SECRET_ASK_QUESTION',
  );
  assert.equal(env.store.posts.listRepliesForSolicit(askPost.id, { viewer: 'internal_gather' })[0].payload.body, 'SECRET_CHILD_REPLY');

  env.store.posts.appendBroadcast({ caseId, segment: 1, refPostId: qPost.id, payload: { summary: '齐卷' } });
  assert.equal(env.store.posts.getPostById(childReply.id).payload.body, 'SECRET_CHILD_REPLY');
  assert.equal(env.store.getRun(childRun.id).preview, 'SECRET_CHILD_PREVIEW');
  assert.equal(env.store.getRun(retRun.id).preview, 'SECRET_RETURN_PREVIEW');
});

test('轮内 ask（source_run_id 为空 + parentRunId）纳入盲审闭包，超过 100 帖后 blindReviewPending 仍为 true 且保护 current_q', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-inline' });
  const cInline = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-inline-mask',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '轮内 ask 盲审遮罩与超过 100 帖',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker' },
        { id: 'helper', role: 'advisor', profile: 'worker' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const blindQ = env.store.posts.appendSolicit({
    caseId: cInline.receipt.caseId,
    segment: 1,
    toMembers: ['r1'],
    payload: { independentReview: true },
  });
  const r1Run = env.store.reserveRuns({
    caseId: cInline.receipt.caseId,
    triggerPostId: blindQ.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    instanceId: 'inst-inline',
  }).runs[0];
  const inlineAsk = env.store.posts.appendRunPost({
    caseId: cInline.receipt.caseId,
    segment: 1,
    kind: 'ask',
    fromMember: 'r1',
    toMembers: ['helper'],
    refPostId: blindQ.id,
    sourceRunId: null,
    payload: { inline: true, parentRunId: r1Run.id, question: 'INLINE_BLIND_SECRET' },
  }).post;
  const inlineChildRun = env.store.reserveRuns({
    caseId: cInline.receipt.caseId,
    triggerPostId: inlineAsk.id,
    runs: [{ memberId: 'helper', purpose: 'research', access: 'read' }],
    instanceId: 'inst-inline',
  }).runs[0];
  const inlineReply = env.store.settleRun({
    runId: inlineChildRun.id,
    instanceId: 'inst-inline',
    status: 'completed',
    result: { preview: 'INLINE_CHILD_SECRET_PREVIEW' },
    replyPost: { fromMember: 'helper', refPostId: inlineAsk.id, payload: { body: 'INLINE_CHILD_SECRET_BODY' } },
  }).post;

  // 插入 105 条普通帖突破默认 100 帖分页
  for (let i = 0; i < 105; i += 1) {
    env.store.posts.appendSolicit({
      caseId: cInline.receipt.caseId,
      segment: 1,
      toMembers: ['helper'],
      payload: { returnFromAsk: inlineAsk.id, text: `filler-${i}` },
    });
  }
  const view = env.store.getCase(cInline.receipt.caseId);
  assert.equal(view.blindReviewPending, true, '超过 100 帖后 blindReviewPending 仍必须为 true');
  assert.equal(view.currentQ, blindQ.id, 'returnFromAsk 不得覆盖未公开盲审 current_q');
  assertBlindPendingHidden(env.store.posts.getPostById(inlineAsk.id), ['INLINE_BLIND_SECRET']);
  assertBlindPendingHidden(env.store.posts.getPostById(inlineReply.id), ['INLINE_CHILD_SECRET_BODY']);
  assert.equal(env.store.getRun(inlineChildRun.id).blindPending, true);
  assert.equal(env.store.getRun(inlineChildRun.id).preview, null);
});

test('未公开盲审期间阻断 resume(next=review) 与后续 solicit 覆盖 current_q，且不递增段号或版本', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-guard-q' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-guard-q',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: '保护未公开盲审 Q',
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
  env.store.reserveRuns({
    caseId: c.receipt.caseId,
    triggerPostId: qBlind.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    instanceId: 'inst-guard-q',
  });
  const paused = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-gq-pause', caseId: c.receipt.caseId, expectedRevision: 1 },
  });
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-gq-res', caseId: c.receipt.caseId, expectedRevision: paused.receipt.revision, next: 'review' },
    }),
    ERROR_CODES.STALE_CONTROL,
  );
  const afterRefused = env.store.getCase(c.receipt.caseId);
  assert.equal(afterRefused.state, 'waiting');
  assert.equal(afterRefused.segment, 1);
  assert.equal(afterRefused.revision, paused.receipt.revision);
  assert.equal(afterRefused.currentQ, qBlind.id);

  env.store.posts.appendSolicit({
    caseId: c.receipt.caseId,
    segment: 1,
    toMembers: ['r2'],
    payload: { independentReview: true },
  });
  assert.equal(env.store.getCase(c.receipt.caseId).currentQ, qBlind.id);
});

test('盲审三态：in_flight 与 ready_to_publish 阻断重审，failed_incomplete 允许重审且旧卷永久封存', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-tri' });
  const cLoop = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-tri-loop',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '盲审三态测试',
      members: [
        { id: 'author', role: 'author', profile: 'worker' },
        { id: 'r1', role: 'reviewer', profile: 'worker' },
        { id: 'r2', role: 'reviewer', profile: 'gpt-expert' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
  });
  const i1Settle = env.store.settleRun({
    runId: cLoop.runs[0].id,
    instanceId: 'inst-tri',
    status: 'completed',
    deliveryPost: { fromMember: 'author', payload: { isValidDelivery: true } },
  });
  const d1 = i1Settle.post;
  const q1 = env.store.posts.appendSolicit({
    caseId: cLoop.receipt.caseId,
    segment: 1,
    refPostId: d1.id,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true, phase: 'review', deliveryPostId: d1.id },
  });
  const rsvQ1 = env.store.reserveRuns({
    caseId: cLoop.receipt.caseId,
    segment: 1,
    triggerPostId: q1.id,
    runs: [
      { memberId: 'r1', purpose: 'review', access: 'read' },
      { memberId: 'r2', purpose: 'review', access: 'read' },
    ],
    instanceId: 'inst-tri',
  });

  // in_flight 阻断重审
  env.store.settleRun({
    runId: rsvQ1.runs[0].id,
    instanceId: 'inst-tri',
    status: 'completed',
    result: { preview: 'OLD_Q1_SECRET_REPLY' },
    replyPost: { fromMember: 'r1', refPostId: q1.id, payload: { text: 'OLD_Q1_SECRET_REPLY' } },
  });
  const p1 = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-tri-p1', caseId: cLoop.receipt.caseId, expectedRevision: 1 },
  });
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-tri-blk1', caseId: cLoop.receipt.caseId, expectedRevision: p1.receipt.revision, next: 'review' },
    }),
    ERROR_CODES.STALE_CONTROL,
  );

  // ready_to_publish 仍阻断重审
  const cReady = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-tri-ready',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '齐卷待公开阻断测试',
      members: [
        { id: 'author', role: 'author', profile: 'worker' },
        { id: 'r1', role: 'reviewer', profile: 'worker' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const qReady = env.store.posts.appendSolicit({
    caseId: cReady.receipt.caseId,
    segment: 1,
    toMembers: ['r1'],
    payload: { independentReview: true, phase: 'review' },
  });
  const rsvReady = env.store.reserveRuns({
    caseId: cReady.receipt.caseId,
    segment: 1,
    triggerPostId: qReady.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    instanceId: 'inst-tri',
  });
  env.store.settleRun({
    runId: rsvReady.runs[0].id,
    instanceId: 'inst-tri',
    status: 'completed',
    replyPost: { fromMember: 'r1', refPostId: qReady.id, payload: { text: 'READY_SECRET' } },
  });
  const pReady = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-tri-p-ready', caseId: cReady.receipt.caseId, expectedRevision: 1 },
  });
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-tri-blk2', caseId: cReady.receipt.caseId, expectedRevision: pReady.receipt.revision, next: 'review' },
    }),
    ERROR_CODES.STALE_CONTROL,
  );

  // failed_incomplete 允许显式重审，新 Q2 公开后 Q1 旧卷仍永久封存
  env.store.settleRun({
    runId: rsvQ1.runs[1].id,
    instanceId: 'inst-tri',
    status: 'failed',
    reason: 'reviewer_crash',
  });
  const resLoop = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-tri-ok', caseId: cLoop.receipt.caseId, expectedRevision: p1.receipt.revision, next: 'review' },
  });
  assert.equal(resLoop.case.state, 'running');
  assert.equal(resLoop.case.segment, 2);

  const q2 = env.store.posts.appendSolicit({
    caseId: cLoop.receipt.caseId,
    segment: 2,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true, phase: 'review' },
  });
  assert.equal(env.store.getCase(cLoop.receipt.caseId).currentQ, q2.id);

  env.store.posts.appendReply({ caseId: cLoop.receipt.caseId, segment: 2, fromMember: 'r1', refPostId: q2.id, payload: { text: 'Q2_PUBLIC_R1' } });
  env.store.posts.appendReply({ caseId: cLoop.receipt.caseId, segment: 2, fromMember: 'r2', refPostId: q2.id, payload: { text: 'Q2_PUBLIC_R2' } });
  env.store.posts.appendBroadcast({ caseId: cLoop.receipt.caseId, segment: 2, refPostId: q2.id, payload: { kind: 'gather' } });

  const extView = env.store.getCase(cLoop.receipt.caseId, { viewer: 'external' });
  const oldReply = extView.posts.find((p) => p.kind === 'reply' && p.refPostId === q1.id);
  assertBlindPendingHidden(oldReply, ['OLD_Q1_SECRET_REPLY']);
  assert.equal(oldReply.blindPending, true);
  assert.equal(extView.posts.find((p) => p.kind === 'reply' && p.refPostId === q2.id && p.fromMember === 'r1').payload.text, 'Q2_PUBLIC_R1');
});

test('迟到 delivery 仅归档不覆盖旧段/暂停态 cases.current_v', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-late-v' });
  const cLateV = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-late-v',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '迟到交付不覆盖 current_v',
      members: [{ id: 'a1', profile: 'worker' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const qLate = env.store.posts.appendSolicit({ caseId: cLateV.receipt.caseId, segment: 1, toMembers: ['a1'], payload: {} });
  const runLate = env.store.reserveRuns({
    caseId: cLateV.receipt.caseId,
    segment: 1,
    triggerPostId: qLate.id,
    runs: [{ memberId: 'a1' }],
    instanceId: 'inst-late-v',
  }).runs[0];
  const pLate = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-late-pause', caseId: cLateV.receipt.caseId, expectedRevision: 1 },
  });
  const rLate = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-late-res', caseId: cLateV.receipt.caseId, expectedRevision: pLate.receipt.revision, next: 'continue' },
  });
  assert.equal(rLate.receipt.segment, 2);

  const lateDeliv = env.store.settleRun({
    runId: runLate.id,
    instanceId: 'inst-late-v',
    status: 'completed',
    deliveryPost: { payload: { summary: '旧段迟答归档' } },
  });
  assert.equal(lateDeliv.postCreated, true);
  assert.equal(env.store.getCase(cLateV.receipt.caseId).currentV, null);
});

test('TD-P3-4：loadCaseStatusVisibilityContext 返回完整 Set 形状，传入投影函数零 TypeError', (t) => {
  const emptyCtx = loadCaseStatusVisibilityContext(null, 'c-none', []);
  for (const key of [
    'blindSolicitIds',
    'publishedSolicitIds',
    'unpublishedBlindSolicitIds',
    'hiddenReplyPostIds',
    'hiddenPeerPostIds',
    'hiddenReturnSolicitPostIds',
    'hiddenRunIds',
  ]) {
    assert.ok(emptyCtx.blindCtx[key] instanceof Set, `空上下文缺少 Set 字段：${key}`);
  }
  assert.equal(projectRunForVisibility({ id: 'r1', triggerPostId: 1 }, emptyCtx.blindCtx).id, 'r1');
  assert.equal(projectPostForVisibility({ id: 1, kind: 'reply', refPostId: 2 }, emptyCtx.blindCtx).id, 1);

  const env = createStoreFixture(t);
  const start = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-td-p3-4',
      template: 'review_loop',
      projectPath: env.projRoot,
      brief: 'status visibility shape',
      members: [
        { id: 'author', role: 'author', profile: 'worker' },
        { id: 'r1', role: 'reviewer', profile: 'worker' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = start.receipt.caseId;
  const qBlind = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['r1'],
    payload: { independentReview: true },
  });
  const r1 = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qBlind.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
  }).runs[0];
  const activeRun = { id: r1.id, trigger_post_id: qBlind.id, status: 'running', released_at: null };
  // 真实 SQLite 句柄直接调用 loadCaseStatusVisibilityContext 覆盖活跃盲审快路径并校验真实投影
  const auxDb = env.openAuxDb();
  const activeCtx = loadCaseStatusVisibilityContext(auxDb, caseId, [activeRun]);
  for (const key of [
    'blindSolicitIds',
    'publishedSolicitIds',
    'unpublishedBlindSolicitIds',
    'hiddenReplyPostIds',
    'hiddenPeerPostIds',
    'hiddenReturnSolicitPostIds',
    'hiddenRunIds',
  ]) {
    assert.ok(activeCtx.blindCtx[key] instanceof Set, `活跃盲审上下文缺少 Set 字段：${key}`);
  }
  assert.equal(activeCtx.blindCtx.hasActiveBlindReview, true);
  const projectedActiveRun = projectRunForVisibility(r1, activeCtx.blindCtx);
  assert.equal(projectedActiveRun.hidden, true);
  assert.equal(projectedActiveRun.blindPending, true);

  const statusRes = env.store.getCaseStatus(caseId);
  assert.equal(statusRes.blindReviewPending, true);
  assert.equal(statusRes.activeRunCount, 1);
  const wsList = env.store.getCase(caseId).workspaces;
  assert.equal(Array.isArray(wsList), true);
});
