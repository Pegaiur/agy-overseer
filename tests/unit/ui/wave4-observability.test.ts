// tests/unit/ui/wave4-observability.test.ts — Wave 4 纯逻辑单元测试（blockingBlind 三态、review_loop 阶段轨、salon 共识矩阵、toolEvents 归类折叠与 agy-acp usageSummary；零 DOM / 零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  TOOL_EVENTS_COLLAPSE_THRESHOLD,
  deriveAgyUsageSummaryDisplay,
  deriveBlockingBlindVisual,
  deriveReviewLoopRail,
  deriveSalonConsensusMatrix,
  deriveToolEventsSummary,
} from '@ovsr/ui';

function makeCompactCase(
  overrides: Partial<BoardCompactCaseProjection> = {},
): BoardCompactCaseProjection {
  return {
    caseId: 'case-w4-1',
    template: 'review_loop',
    projectId: 'proj-w4',
    projectRoot: '/demo/w4',
    title: 'Wave 4 单测 Case',
    state: 'waiting',
    reason: null,
    revision: 3,
    segment: 2,
    waitId: 'case-w4-1.s2',
    remainingRuns: 4,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-w4',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:10:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'config' | 'members' | 'posts' | 'runs' | 'currentQ'>> = {},
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: 'brief',
    actorSubject: 'host',
    config: extra.config ?? {},
    members: extra.members ?? [],
    returnHolds: {},
    currentV: 1,
    currentQ: extra.currentQ ?? 0,
    posts: extra.posts ?? [],
    runs: extra.runs ?? [],
    workspaces: [],
  };
}

function makePost(
  id: number,
  caseId: string,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId,
    segment: 1,
    kind,
    fromMember: 'host',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:01:00.000Z',
    ...extra,
  };
}

function makeRunSlice(
  overrides: Partial<Pick<BoardRunProjection, 'adapter' | 'result'>> = {},
): Pick<BoardRunProjection, 'adapter' | 'result'> {
  return {
    adapter: 'agy-acp',
    result: null,
    ...overrides,
  };
}

test('blockingBlind 三态进度条：覆盖 in_flight / ready_to_publish / failed_incomplete、席位回退链与盲审零泄漏', () => {
  // 0. 非阻塞态返回 null
  const inactive = makeCompactCase({ blockingBlind: { blocked: false, state: null, solicitPostId: null } });
  assert.equal(deriveBlockingBlindVisual(inactive, makeDetail(inactive)), null);

  // 1. in_flight：优先从 solicitPost.toMembers 读取目标席位，严格映射中性状态且零泄漏正文/结论/ask_human
  const inFlightCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 202 },
  });
  const inFlightDetail = makeDetail(inFlightCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
      { id: 'rev-c', role: 'reviewer' },
    ],
    posts: [
      makePost(202, inFlightCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['rev-a', 'rev-b', 'rev-c'] }),
      makePost(
        203,
        inFlightCase.caseId,
        'reply',
        {
          text: 'SECRET_BLIND_BODY_A',
          preview: 'SECRET_BLIND_PREVIEW',
          parsedAction: { ok: true, action: { action: 'ask_human', outcome: 'changes_requested', question: 'SECRET_Q', options: ['SECRET_OPT'] } },
        },
        { segment: 2, fromMember: 'rev-a', refPostId: 202, sourceRunId: 'run-a', hidden: true, blindPending: true },
      ),
    ],
    runs: [
      { runId: 'run-a', memberId: 'rev-a', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 202, status: 'completed', hidden: true, blindPending: true },
      { runId: 'run-b', memberId: 'rev-b', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 202, status: 'running', hidden: true, blindPending: true },
    ],
  });
  const vInFlight = deriveBlockingBlindVisual(inFlightCase, inFlightDetail);
  assert.ok(vInFlight);
  assert.equal(vInFlight.state, 'in_flight');
  assert.equal(vInFlight.stateLabel, '盲审齐卷中（在途轻提示）');
  assert.equal(vInFlight.totalSeats, 3);
  assert.equal(vInFlight.submittedCount, 1);
  assert.equal(vInFlight.inFlightCount, 1);
  assert.equal(vInFlight.pendingCount, 1);
  assert.equal(vInFlight.incompleteCount, 0);
  assert.equal(vInFlight.progressPercent, 33);
  assert.deepEqual(
    vInFlight.seats.map((s) => [s.memberId, s.status, s.label]),
    [
      ['rev-a', 'submitted', '已交卷'],
      ['rev-b', 'reviewing', '评审中'],
      ['rev-c', 'pending', '待命'],
    ],
  );
  const serialized = JSON.stringify(vInFlight);
  for (const secret of ['SECRET_BLIND_BODY_A', 'SECRET_BLIND_PREVIEW', 'SECRET_Q', 'SECRET_OPT', 'changes_requested']) {
    assert.equal(serialized.includes(secret), false, `盲审进度条不混入正文 ${secret}`);
  }

  // 2. ready_to_publish：无 toMembers 时回退至 role === 'reviewer' 成员
  const readyCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 301 },
  });
  const readyDetail = makeDetail(readyCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-1', role: 'reviewer' },
      { id: 'rev-2', role: 'reviewer' },
    ],
    runs: [
      { runId: 'r-old', memberId: 'rev-1', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 100, status: 'failed' },
      { runId: 'r-1', memberId: 'rev-1', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 301, status: 'completed' },
      { runId: 'r-2', memberId: 'rev-2', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 301, status: 'completed' },
    ],
  });
  const vReady = deriveBlockingBlindVisual(readyCase, readyDetail);
  assert.ok(vReady);
  assert.equal(vReady.state, 'ready_to_publish');
  assert.equal(vReady.submittedCount, 2);
  assert.equal(vReady.totalSeats, 2);
  assert.equal(vReady.progressPercent, 100);

  // 3. failed_incomplete：无 members 时回退至 triggerPostId === solicitPostId 的 runs
  const failCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'failed_incomplete', solicitPostId: 401 },
  });
  const failDetail = makeDetail(failCase, {
    runs: [
      { runId: 'rf-1', memberId: 'rev-x', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 401, status: 'completed' },
      { runId: 'rf-2', memberId: 'rev-y', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 401, status: 'failed' },
      { runId: 'rf-3', memberId: 'rev-z', adapter: 'agy-acp', purpose: 'review', triggerPostId: 401, status: 'unknown' },
    ],
  });
  const vFail = deriveBlockingBlindVisual(failCase, failDetail);
  assert.ok(vFail);
  assert.equal(vFail.state, 'failed_incomplete');
  assert.equal(vFail.stateLabel, '缺卷可补跑或显式公开');
  assert.equal(vFail.submittedCount, 1);
  assert.equal(vFail.incompleteCount, 2);
  assert.equal(vFail.totalSeats, 3);
  assert.deepEqual(
    vFail.seats.map((s) => [s.memberId, s.status]),
    [
      ['rev-x', 'submitted'],
      ['rev-y', 'incomplete'],
      ['rev-z', 'incomplete'],
    ],
  );

  // 4. 闭案返回 null；已交卷成员主动重跑失败时保留 submitted 并附注最新尝试异常，不误降为未交卷
  assert.equal(
    deriveBlockingBlindVisual(
      makeCompactCase({
        state: 'closed',
        blindReviewPending: true,
        blockingBlind: { blocked: true, state: 'failed_incomplete', solicitPostId: 401 },
      }),
      failDetail,
    ),
    null,
  );
  const retryFailDetail = makeDetail(failCase, {
    posts: [
      makePost(401, failCase.caseId, 'solicit', { independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] }),
      makePost(402, failCase.caseId, 'reply', { text: 'valid reply from a' }, { segment: 1, fromMember: 'rev-a', refPostId: 401, sourceRunId: 'ra-1' }),
    ],
    runs: [
      { runId: 'ra-1', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 401, status: 'completed', updatedAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'ra-2', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 401, status: 'failed', updatedAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'rb-1', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 401, status: 'running', updatedAt: '2026-12-25T00:02:10.000Z' },
    ],
  });
  const vRetryFail = deriveBlockingBlindVisual(failCase, retryFailDetail);
  assert.ok(vRetryFail);
  assert.equal(vRetryFail.submittedCount, 1);
  assert.equal(vRetryFail.incompleteCount, 0);
  const seatA = vRetryFail.seats.find((s) => s.memberId === 'rev-a')!;
  assert.equal(seatA.status, 'submitted');
  assert.equal(seatA.label, '已交卷（最新尝试异常）');
  assert.equal(seatA.runStatus, 'failed');
});

test('review_loop 阶段轨：推导 I1→R1→I2→R2、合并同段多席并发评审、展示非盲结论芯片并严格屏蔽盲审阶段结论', () => {
  const nonReview = makeCompactCase({ template: 'consult' });
  assert.equal(deriveReviewLoopRail(nonReview, makeDetail(nonReview)), null);

  const rlCase = makeCompactCase({
    template: 'review_loop',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 20 },
  });
  const rlDetail = makeDetail(rlCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
    ],
    posts: [
      makePost(10, rlCase.caseId, 'solicit', { independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        11,
        rlCase.caseId,
        'reply',
        { parsedAction: { ok: true, action: { action: 'review', outcome: 'approve' } } },
        { segment: 1, fromMember: 'rev-a', refPostId: 10, sourceRunId: 'run-r1-a' },
      ),
      makePost(
        12,
        rlCase.caseId,
        'reply',
        { parsedAction: { ok: true, action: { action: 'review', outcome: 'changes_requested' } } },
        { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'run-r1-b' },
      ),
      makePost(13, rlCase.caseId, 'gather', { kind: 'review_gather' }, { segment: 1, refPostId: 10 }),
      makePost(20, rlCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        21,
        rlCase.caseId,
        'reply',
        {
          text: 'SECRET_R2_TEXT',
          parsedAction: { ok: true, action: { action: 'review', outcome: 'changes_requested' } },
        },
        { segment: 2, fromMember: 'rev-a', refPostId: 20, sourceRunId: 'run-r2-a' },
      ),
    ],
    runs: [
      { runId: 'run-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, purpose: 'implement', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-r1-a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'run-r1-b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:05.000Z' },
      { runId: 'run-i2', memberId: 'author', adapter: 'agy-acp', segment: 2, purpose: 'rework', status: 'completed', createdAt: '2026-12-25T00:04:00.000Z' },
      { runId: 'run-r2-a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 20, status: 'completed', createdAt: '2026-12-25T00:05:00.000Z' },
      { runId: 'run-r2-b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: 20, status: 'completed', createdAt: '2026-12-25T00:05:10.000Z' },
    ],
  });

  const rail = deriveReviewLoopRail(rlCase, rlDetail);
  assert.ok(rail);
  assert.deepEqual(
    rail.nodes.map((n) => n.code),
    ['I1', 'R1', 'I2', 'R2'],
  );

  const [i1, r1, i2, r2] = rail.nodes;
  assert.equal(i1!.label, '实现');

  // R1 已通过 gather 公开：2 席合并，approve + changes_requested 保守合并为需返工
  assert.equal(r1!.seatCount, 2);
  assert.equal(r1!.verdict, 'changes_requested');
  assert.equal(r1!.verdictLabel, '需返工');

  assert.equal(i2!.label, '返工');

  // R2 已拆除盲审遮罩墙：2 席合并，直接展示待核实（缺 rev-b 回复）
  assert.equal(r2!.seatCount, 2);
  assert.equal(r2!.verdict, 'unverified');
  assert.equal(r2!.verdictLabel, '待核实');
});

test('review_loop 真实跨段补跑形态（无 input、triggerPostId=null）：经 control(resume) 与 note 映射不拆裂且交卷进度显示重跑中', () => {
  const c = makeCompactCase({
    template: 'review_loop',
    segment: 2,
    state: 'running',
    activeRunCount: 1,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
  });
  const detail = makeDetail(c, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
    ],
    posts: [
      makePost(10, c.caseId, 'solicit', { stage: 'review', independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        11,
        c.caseId,
        'reply',
        { parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } },
        { segment: 1, fromMember: 'rev-a', refPostId: 10, sourceRunId: 'run-a-ok' },
      ),
      makePost(
        15,
        c.caseId,
        'control',
        { action: 'resume', plan: { reuseSolicitPostId: 10 } },
        { segment: 2, fromMember: null, receipt: { runIds: ['run-b-retry-live'] } },
      ),
      makePost(16, c.caseId, 'note', { reuseSolicitPostId: 10 }, { segment: 2, fromMember: 'host' }),
    ],
    runs: [
      { runId: 'run-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, purpose: 'implement', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-a-ok', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'run-b-fail', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 10, status: 'failed', createdAt: '2026-12-25T00:02:05.000Z' },
      // 真实投影：无 input、triggerPostId=null（经 control(resume) receipt.runIds 归属原 Q10）
      { runId: 'run-b-retry-live', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: null, status: 'running', createdAt: '2026-12-25T00:04:00.000Z' },
    ],
  });

  // 1) 阶段轨不拆裂为 R1/R2，保持单一 R1 节点且处于 running
  const railInFlight = deriveReviewLoopRail(c, detail)!;
  assert.deepEqual(railInFlight.nodes.map((n) => n.code), ['I1', 'R1']);
  assert.equal(railInFlight.nodes[1]!.runCount, 3);
  assert.equal(railInFlight.nodes[1]!.status, 'running');

  // 2) 交卷进度将正在重跑的 rev-b 准确显示为 reviewing（而非误停留在 incomplete）
  const blindInFlight = deriveBlockingBlindVisual(c, detail)!;
  const seatB = blindInFlight.seats.find((s) => s.memberId === 'rev-b')!;
  assert.equal(seatB.status, 'reviewing');
  assert.equal(seatB.label, '评审中');
  assert.equal(seatB.runStatus, 'running');

  // 3) 若补跑完成并交回 approve（仍无 input、triggerPostId=null，仅经 reply refPostId=10 / note 关联）
  const settledCase = makeCompactCase({
    template: 'review_loop',
    segment: 2,
    state: 'waiting',
    blockingBlind: { blocked: false, state: 'ready_to_publish', solicitPostId: 10 },
  });
  const settledDetail = makeDetail(settledCase, {
    ...detail,
    posts: [
      ...detail.posts,
      makePost(
        18,
        c.caseId,
        'reply',
        { parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } },
        { segment: 2, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'run-b-retry-live' },
      ),
    ],
    runs: [
      detail.runs[0]!,
      detail.runs[1]!,
      detail.runs[2]!,
      { runId: 'run-b-retry-live', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: null, status: 'completed', createdAt: '2026-12-25T00:04:00.000Z' },
      // 模拟经 note 帖（triggerPostId=16）发起的 rev-a 主动重跑失败，不得降级已有效 approve
      { runId: 'run-a-note-fail', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 16, status: 'failed', createdAt: '2026-12-25T00:05:00.000Z' },
    ],
  });
  const railSettled = deriveReviewLoopRail(settledCase, settledDetail)!;
  assert.deepEqual(railSettled.nodes.map((n) => n.code), ['I1', 'R1']);
  assert.equal(railSettled.nodes[1]!.runCount, 4);
  assert.equal(railSettled.nodes[1]!.verdict, 'approved');
});

test('review_loop 跨段同 solicitPostId 聚合不拆裂，历史失败 Run 不得降级已有有效答卷或已通过同 Q', () => {
  const c = makeCompactCase({ template: 'review_loop', segment: 2 });
  const detail = makeDetail(c, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
    ],
    posts: [
      makePost(10, c.caseId, 'solicit', { stage: 'review', independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        11,
        c.caseId,
        'reply',
        { parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } },
        { segment: 1, fromMember: 'rev-a', refPostId: 10, sourceRunId: 'run-a-ok' },
      ),
      makePost(
        12,
        c.caseId,
        'reply',
        { parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } },
        { segment: 2, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'run-b-retry-ok' },
      ),
    ],
    runs: [
      { runId: 'run-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, purpose: 'implement', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-a-ok', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z', updatedAt: '2026-12-25T00:02:30.000Z' },
      { runId: 'run-b-fail', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 10, status: 'failed', createdAt: '2026-12-25T00:02:05.000Z', updatedAt: '2026-12-25T00:02:20.000Z' },
      // 跨段 seg=2 原 Q10 补跑成功（rev-b）与主动重跑失败（rev-a，不产生新答卷，旧 approve 仍有效）
      { runId: 'run-b-retry-ok', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:04:00.000Z', updatedAt: '2026-12-25T00:04:30.000Z', input: { turnContext: { solicitPostId: 10 } } } as BoardCaseDetailProjection['runs'][number],
      { runId: 'run-a-retry-fail', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 10, status: 'failed', createdAt: '2026-12-25T00:04:05.000Z', updatedAt: '2026-12-25T00:04:20.000Z', input: { turnContext: { solicitPostId: 10 } } } as BoardCaseDetailProjection['runs'][number],
    ],
  });

  const rail = deriveReviewLoopRail(c, detail)!;
  assert.deepEqual(rail.nodes.map((n) => n.code), ['I1', 'R1']);
  const r1 = rail.nodes[1]!;
  assert.equal(r1.seatCount, 2);
  assert.equal(r1.runCount, 4);
  assert.equal(r1.verdict, 'approved');
  assert.equal(r1.verdictLabel, '已通过');
});

test('salon 席位共识矩阵：区分 unanimous/explicit、统计最新段与公开帖数并阻断盲审帖计入公开共识', () => {
  const nonSalon = makeCompactCase({ template: 'single' });
  assert.equal(deriveSalonConsensusMatrix(nonSalon, makeDetail(nonSalon)), null);

  const salonCase = makeCompactCase({
    template: 'salon',
    segment: 2,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 500 },
  });
  const salonDetail = makeDetail(salonCase, {
    config: { salonEnd: 'explicit' },
    members: [
      { id: 'arch', alias: '架构席', role: 'architect', access: 'read' },
      { id: 'rev', alias: '复核席', role: 'reviewer', access: 'read' },
      { id: 'ops', alias: '运维席', role: 'ops', access: 'read' },
      { id: 'sec', alias: '安全席', role: 'security', access: 'read' },
      { id: 'qa', alias: '测试席', role: 'qa', access: 'read' },
    ],
    posts: [
      makePost(500, salonCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['sec'] }),
      makePost(501, salonCase.caseId, 'reply', { stage: 'salon_turn', round: 1, explicitComplete: false, text: 'seg1 arch' }, { segment: 1, fromMember: 'arch' }),
      makePost(
        502,
        salonCase.caseId,
        'reply',
        { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'seg2 arch agree', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
        { segment: 2, fromMember: 'arch' },
      ),
      makePost(503, salonCase.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: false, text: 'seg2 rev comment' }, { segment: 2, fromMember: 'rev' }),
      // 盲审隐藏帖含 complete，严禁计入公开共识数或公开总帖数
      makePost(
        504,
        salonCase.caseId,
        'reply',
        { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'SECRET_SALON_BLIND', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
        { segment: 2, fromMember: 'sec', refPostId: 500, hidden: true, blindPending: true },
      ),
    ],
    runs: [
      { runId: 'sr-arch', memberId: 'arch', adapter: 'agy-acp', segment: 2, status: 'completed' },
      { runId: 'sr-rev', memberId: 'rev', adapter: 'codex-gpt', segment: 2, status: 'completed' },
      { runId: 'sr-ops', memberId: 'ops', adapter: 'hermes-acp', segment: 2, status: 'running' },
      { runId: 'sr-sec', memberId: 'sec', adapter: 'codex-gpt', segment: 2, triggerPostId: 500, status: 'completed', hidden: true, blindPending: true },
      { runId: 'sr-qa', memberId: 'qa', adapter: 'agy-acp', segment: 2, status: 'failed' },
    ],
  });

  const matrix = deriveSalonConsensusMatrix(salonCase, salonDetail);
  assert.ok(matrix);
  assert.equal(matrix.mode, 'explicit');
  assert.equal(matrix.modeLabel, '显式结案 (explicit)');
  assert.equal(matrix.phase, 'salon_turn');
  assert.equal(matrix.currentRound, 2);
  assert.equal(matrix.roundLabel, '公开第 2 轮');
  assert.equal(matrix.totalParticipants, 5);
  assert.equal(matrix.consentedCount, 2);

  const byId = new Map(matrix.rows.map((r) => [r.memberId, r]));
  assert.equal(byId.get('arch')?.status, 'consented');
  assert.equal(byId.get('arch')?.publicPostCount, 2);
  assert.equal(byId.get('rev')?.status, 'spoken');
  assert.equal(byId.get('ops')?.status, 'speaking');
  assert.equal(byId.get('sec')?.status, 'consented');
  assert.equal(byId.get('sec')?.consented, true);
  assert.equal(byId.get('sec')?.publicPostCount, 1);
  assert.equal(byId.get('qa')?.status, 'error');

  // 默认配置缺省时为全员一致 (unanimous)
  const defaultSalon = deriveSalonConsensusMatrix(
    makeCompactCase({ template: 'salon', segment: 1 }),
    makeDetail(makeCompactCase({ template: 'salon', segment: 1 }), { members: [{ id: 'm1', role: 'member' }] }),
  );
  assert.equal(defaultSalon?.mode, 'unanimous');
  assert.equal(defaultSalon?.rows[0]?.status, 'waiting');
});

test('toolEvents 归类折叠轨迹：5 类稳定归类、防路径误判与 >5 默认折叠阈值', () => {
  assert.equal(TOOL_EVENTS_COLLAPSE_THRESHOLD, 5);

  const fiveEvents = [
    { title: 'read_file packages/mcp/src/server.ts', status: 'completed' },
    { title: 'run_command pnpm run typecheck', status: 'completed' },
    { title: 'grep_search BoardApp packages/ui', status: 'running' },
    { title: 'mcp:ovsr-peer/ask_peer reviewer', status: 'failed' },
    { title: 'custom_telemetry_flush', status: 'ok' },
  ];
  const sum5 = deriveToolEventsSummary(makeRunSlice({ result: { toolEvents: fiveEvents } }));
  assert.equal(sum5.totalCount, 5);
  assert.equal(sum5.defaultCollapsed, false, '5 条及以下默认展开');
  assert.equal(sum5.completedCount, 3);
  assert.equal(sum5.runningCount, 1);
  assert.equal(sum5.failedCount, 1);
  assert.deepEqual(
    sum5.groups.map((g) => [g.category, g.count]),
    [
      ['file', 1],
      ['command', 1],
      ['search', 1],
      ['mcp', 1],
      ['other', 1],
    ],
  );
  // 关键防误判：read_file packages/mcp/src/server.ts 必须归入 file 而非 mcp
  assert.equal(sum5.groups.find((g) => g.category === 'file')?.events[0]?.title, 'read_file packages/mcp/src/server.ts');

  const sixEvents = [...fiveEvents, { title: 'write_file packages/ui/src/a.ts', status: 'completed' }];
  const sum6 = deriveToolEventsSummary(makeRunSlice({ result: { toolEvents: sixEvents } }));
  assert.equal(sum6.totalCount, 6);
  assert.equal(sum6.defaultCollapsed, true, '超过 5 条默认折叠');
});

test('agy-acp usageSummary：严守适配器门槛、突出 acp_wire_partial、真实 0 保留且缺省严禁伪造 0 或费用', () => {
  const partialUsage = {
    source: 'acp_wire_partial',
    inputTokens: 12000,
    cachedReadTokens: 36000,
    outputTokens: 0, // 真实 0 必须保留
    cacheHitRate: 0.725,
    steps: 4,
    // 故意省略 cachedWriteTokens / thoughtTokens / totalTokens / maxContextTokens / firstStepCacheHitRate / cacheDropCount
  };

  const display = deriveAgyUsageSummaryDisplay(
    makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: partialUsage } }),
  );
  assert.ok(display);
  assert.equal(display.source, 'acp_wire_partial');
  assert.equal(display.isPartial, true);
  assert.equal(display.badgeLabel, '部分统计 (acp_wire_partial)');
  assert.deepEqual(
    display.metrics.map((m) => [m.key, m.valueText]),
    [
      ['inputTokens', '12,000'],
      ['cachedReadTokens', '36,000'],
      ['outputTokens', '0'],
      ['steps', '4'],
      ['cacheHitRate', '72.5%'],
    ],
  );
  assert.equal(JSON.stringify(display).includes('$'), false, '严禁编造美元费用');

  // 完整 acp_wire
  const fullDisplay = deriveAgyUsageSummaryDisplay(
    makeRunSlice({
      adapter: 'agy-acp',
      result: {
        usageSummary: {
          source: 'acp_wire',
          inputTokens: 1000,
          cachedReadTokens: 1000,
          firstStepCacheHitRate: 0.5,
          cacheDropCount: 0,
        },
      },
    }),
  );
  assert.ok(fullDisplay);
  assert.equal(fullDisplay.isPartial, false);
  assert.equal(fullDisplay.badgeLabel, 'AGY Wire (acp_wire)');
  assert.ok(fullDisplay.metrics.some((m) => m.key === 'firstStepCacheHitRate' && m.valueText === '50.0%'));
  assert.ok(fullDisplay.metrics.some((m) => m.key === 'cacheDropCount' && m.valueText === '0'));

  // 非 agy-acp、非法 source、非法/空字段一律返回 null
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'codex-gpt', result: { usageSummary: partialUsage } })),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'hermes-acp', result: { usageSummary: partialUsage } })),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: { source: 'estimated', inputTokens: 10 } } })),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: { source: 'acp_wire', inputTokens: -5, cacheHitRate: 1.5 } } })),
    null,
  );
});
