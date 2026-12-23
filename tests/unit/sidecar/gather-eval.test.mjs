// tests/unit/sidecar/gather-eval.test.mjs — resolveConsultFinalReplyForMember 纯多跳链路追踪与环路守卫单测（零 SQLite/引擎）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeNextSalonRoundAfterBlindGather,
  computeSalonRoundUnanimousMembers,
  evaluateGatherStatus,
  hasOtherActiveConsultSiblings,
  resolveConsultFinalReplyForMember,
} from '../../../src/sidecar/advance-gather-eval.mjs';

function makeInMemoryPostsStore(posts) {
  return {
    posts: {
      listPostsByCaseAndKind(_caseId, kind) {
        return posts.filter((p) => p.kind === kind);
      },
      listRepliesForSolicit(refPostId) {
        return posts.filter((p) => p.kind === 'reply' && p.refPostId === refPostId);
      },
      getGatherBroadcastForSolicit(refPostId) {
        return posts.find((p) => p.kind === 'broadcast' && p.refPostId === refPostId) ?? null;
      },
    },
  };
}

test('resolveConsultFinalReplyForMember 完整追踪 9 跳 ask_peer → ask_return 链不截断', () => {
  const posts = [];
  const runs = [];
  let nextPostId = 1;

  const q1 = { id: nextPostId++, kind: 'solicit', fromMember: null, toMembers: ['e1'] };
  posts.push(q1);

  let prevRunId = 'run-e1-0';
  let prevTriggerId = q1.id;
  runs.push({ id: prevRunId, memberId: 'e1', triggerPostId: prevTriggerId, status: 'completed' });

  let initialReply = null;
  for (let hop = 0; hop < 9; hop += 1) {
    const hopReply = {
      id: nextPostId++,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: prevTriggerId,
      sourceRunId: prevRunId,
      payload: {
        phase: hop === 0 ? 'consult' : 'ask_return',
        action: { action: 'ask_peer', to: ['e2'] },
      },
    };
    posts.push(hopReply);
    if (hop === 0) initialReply = hopReply;

    const askPost = {
      id: nextPostId++,
      kind: 'ask',
      fromMember: 'e1',
      toMembers: ['e2'],
      refPostId: prevTriggerId,
      sourceRunId: prevRunId,
      payload: { inline: false },
    };
    posts.push(askPost);

    const askReplyRunId = `run-e2-${hop}`;
    runs.push({ id: askReplyRunId, memberId: 'e2', triggerPostId: askPost.id, status: 'completed' });
    posts.push({
      id: nextPostId++,
      kind: 'reply',
      fromMember: 'e2',
      refPostId: askPost.id,
      sourceRunId: askReplyRunId,
      payload: { phase: 'ask_reply' },
    });

    const askBc = {
      id: nextPostId++,
      kind: 'broadcast',
      fromMember: null,
      toMembers: ['e1'],
      refPostId: askPost.id,
      payload: { kind: 'ask_gather', askPostId: askPost.id, replies: [] },
    };
    posts.push(askBc);

    prevRunId = `run-e1-${hop + 1}`;
    prevTriggerId = askBc.id;
    runs.push({ id: prevRunId, memberId: 'e1', triggerPostId: prevTriggerId, status: 'completed' });
  }

  const finalReply = {
    id: nextPostId++,
    kind: 'reply',
    fromMember: 'e1',
    refPostId: prevTriggerId,
    sourceRunId: prevRunId,
    payload: { phase: 'ask_return', action: { action: 'complete' } },
  };
  posts.push(finalReply);

  const res = resolveConsultFinalReplyForMember({
    caseRecord: { id: 'case-9hop' },
    initialReply,
    store: makeInMemoryPostsStore(posts),
    runs,
  });
  assert.equal(res.status, 'reply');
  assert.equal(res.post.id, finalReply.id);
});

test('TD-P0-6：ask_return 首试退还 hold 后经 resume 换绑 controlPost.id 重试成功仍正确定位续答帖', () => {
  const posts = [
    { id: 1, kind: 'solicit', fromMember: null, toMembers: ['e1', 'e2'] },
    {
      id: 2,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: 1,
      sourceRunId: 'run-e1-0',
      payload: { phase: 'consult', action: { action: 'ask_peer', to: ['e3'] } },
    },
    { id: 3, kind: 'ask', fromMember: 'e1', toMembers: ['e3'], refPostId: 1, sourceRunId: 'run-e1-0', payload: { inline: false } },
    { id: 4, kind: 'reply', fromMember: 'e3', refPostId: 3, sourceRunId: 'run-e3-0', payload: { phase: 'ask_reply' } },
    { id: 5, kind: 'broadcast', fromMember: null, toMembers: ['e1'], refPostId: 3, payload: { kind: 'ask_gather', askPostId: 3, replies: [] } },
    { id: 6, kind: 'control', fromMember: null, toMembers: [], payload: { action: 'resume' } },
    {
      id: 7,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: 6,
      sourceRunId: 'run-e1-ret-2',
      payload: { phase: 'ask_return', action: { action: 'complete' } },
    },
  ];
  const runs = [
    { id: 'run-e1-0', memberId: 'e1', triggerPostId: 1, status: 'completed' },
    { id: 'run-e3-0', memberId: 'e3', triggerPostId: 3, status: 'completed' },
    // 首试挂在 askBc(#5) 上启前阻断并退还 hold
    {
      id: 'run-e1-ret-1',
      memberId: 'e1',
      triggerPostId: 5,
      status: 'blocked',
      input: { phase: 'ask_return', askPostId: 3 },
      result: { returnHoldRestored: true },
    },
    // 重试为避开 UNIQUE(trigger_post_id, member_id) 改挂 controlPost(#6) 并成功完成
    {
      id: 'run-e1-ret-2',
      memberId: 'e1',
      triggerPostId: 6,
      status: 'completed',
      input: { phase: 'ask_return', askPostId: 3 },
      result: {},
    },
  ];

  const res = resolveConsultFinalReplyForMember({
    caseRecord: { id: 'case-ret-retry' },
    initialReply: posts[1],
    store: makeInMemoryPostsStore(posts),
    runs,
  });
  assert.equal(res.status, 'reply');
  assert.equal(res.post.id, 7);

  // 若重试 Run 仍在执行中，须报告 in_flight
  const inFlightRuns = runs.map((r) => (r.id === 'run-e1-ret-2' ? { ...r, status: 'running' } : r));
  const resInFlight = resolveConsultFinalReplyForMember({
    caseRecord: { id: 'case-ret-retry' },
    initialReply: posts[1],
    store: makeInMemoryPostsStore(posts),
    runs: inFlightRuns,
  });
  assert.equal(resInFlight.status, 'in_flight');
});

test('TD-P0-7：记录 peerActionFailure 返回 action_failed 保留拒因，交棒准备中返回 in_flight', () => {
  const posts = [
    { id: 1, kind: 'solicit', fromMember: null, toMembers: ['e1', 'e2'] },
    {
      id: 2,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: 1,
      sourceRunId: 'run-e1-ask',
      payload: { phase: 'consult', action: { action: 'ask_peer', to: ['e2'] } },
    },
    {
      id: 3,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: 1,
      sourceRunId: 'run-e1-ho',
      payload: { phase: 'consult', action: { action: 'handover', to: 'e2' } },
    },
  ];
  const runs = [
    {
      id: 'run-e1-ask',
      memberId: 'e1',
      triggerPostId: 1,
      status: 'completed',
      result: { peerActionFailure: { action: 'ask_peer', code: 'target_busy', reason: 'target_busy', exitClass: 'needs_ruling' } },
    },
    { id: 'run-e1-ho', memberId: 'e1', triggerPostId: 1, status: 'completed', result: {} },
  ];

  const askFailed = resolveConsultFinalReplyForMember({
    caseRecord: { id: 'case-p0-7' },
    initialReply: posts[1],
    store: makeInMemoryPostsStore(posts),
    runs,
  });
  assert.equal(askFailed.status, 'action_failed');
  assert.equal(askFailed.post.id, 2);
  assert.equal(askFailed.failure.reason, 'target_busy');
  assert.equal(askFailed.failure.exitClass, 'needs_ruling');

  const hoPending = resolveConsultFinalReplyForMember({
    caseRecord: { id: 'case-p0-7' },
    initialReply: posts[2],
    store: makeInMemoryPostsStore(posts),
    runs,
    isHandoverPending: (runId) => runId === 'run-e1-ho',
  });
  assert.equal(hoPending.status, 'in_flight');
});

test('盲审回归：保留 returnHold 的返航失败须判为 hold_failed 阻断提前广播，返航续答完成后正常齐卷', () => {
  const posts = [
    { id: 1, kind: 'solicit', fromMember: null, toMembers: ['e1', 'e2'] },
    {
      id: 2,
      kind: 'reply',
      fromMember: 'e1',
      refPostId: 1,
      sourceRunId: 'run-e1',
      payload: { phase: 'consult', action: { action: 'ask_peer', to: ['e2'] } },
    },
    { id: 3, kind: 'reply', fromMember: 'e2', refPostId: 1, sourceRunId: 'run-e2', payload: { text: 'e2 ok' } },
    { id: 4, kind: 'ask', fromMember: 'e1', toMembers: ['e2'], sourceRunId: 'run-e1', payload: {} },
    { id: 5, kind: 'broadcast', refPostId: 4, payload: { kind: 'ask_gather' } },
    { id: 6, kind: 'control', payload: { kind: 'resume' } },
    { id: 7, kind: 'reply', fromMember: 'e1', refPostId: 6, sourceRunId: 'run-e1-ret', payload: { text: 'e1 final' } },
  ];
  const baseRuns = [
    {
      id: 'run-e1',
      memberId: 'e1',
      triggerPostId: 1,
      status: 'completed',
      result: { peerActionFailure: { action: 'ask_peer', code: 'worker_preset_missing', reason: 'worker_preset_missing', exitClass: 'fault' } },
    },
    { id: 'run-e2', memberId: 'e2', triggerPostId: 1, status: 'completed', result: {} },
  ];
  const memStore = makeInMemoryPostsStore(posts);

  // 尚持可重试 returnHold 且无返航 Run：必须判 hold_failed，令 allRepliesPresent=false 防止提前写齐卷广播
  const caseHeld = { id: 'case-hold-fail', template: 'consult', returnHolds: { 4: 1 }, runs: baseRuns };
  const heldRes = resolveConsultFinalReplyForMember({
    caseRecord: caseHeld,
    initialReply: posts[1],
    store: memStore,
    runs: baseRuns,
  });
  assert.equal(heldRes.status, 'hold_failed');
  assert.equal(heldRes.failure.reason, 'worker_preset_missing');

  const gHeld = evaluateGatherStatus(caseHeld, posts[0], memStore);
  assert.equal(gHeld.allRepliesPresent, false);
  assert.equal(gHeld.anyInFlight, false);
  assert.equal(gHeld.actionFailures.length, 1);
  assert.equal(gHeld.actionFailures[0].reason, 'worker_preset_missing');

  // 恢复后返航 Run 完成且 hold 已消费：忽略旧 peerActionFailure，正常取到最终续答并齐卷
  const runsAfterRet = [
    ...baseRuns,
    { id: 'run-e1-ret', memberId: 'e1', triggerPostId: 6, status: 'completed', input: { phase: 'ask_return', askPostId: 4 }, result: {} },
  ];
  const gDone = evaluateGatherStatus(
    { id: 'case-hold-fail', template: 'consult', returnHolds: {}, runs: runsAfterRet },
    posts[0],
    memStore,
  );
  assert.equal(gDone.allRepliesPresent, true);
  assert.equal(gDone.actionFailures.length, 0);
  assert.deepEqual(gDone.replies.map((p) => p.id), [7, 3]);

  // P3-2 读侧回落：peerActionFailure 已被二次消费清除，存在 returnHoldRestored 返航失败 Run 时读取其真实失败原因
  const clearedRuns = [
    { id: 'run-e1', memberId: 'e1', triggerPostId: 1, status: 'completed', result: {} },
    { id: 'run-e2', memberId: 'e2', triggerPostId: 1, status: 'completed', result: {} },
    {
      id: 'run-e1-ret-blocked',
      memberId: 'e1',
      triggerPostId: 6,
      status: 'blocked',
      reason: 'executable_not_found',
      input: { phase: 'ask_return', askPostId: 4 },
      result: { returnHoldRestored: true },
    },
  ];
  const gRestored = evaluateGatherStatus(
    { id: 'case-hold-fail', template: 'consult', returnHolds: { 4: 1 }, runs: clearedRuns },
    posts[0],
    memStore,
  );
  assert.equal(gRestored.allRepliesPresent, false);
  assert.equal(gRestored.actionFailures.length, 1);
  assert.equal(gRestored.actionFailures[0].reason, 'executable_not_found');
  assert.equal(gRestored.actionFailures[0].sourceRunId, 'run-e1');
});

test('R3 #2/#4：hasOtherActiveConsultSiblings 忽略旧段与 inline 子 Run；同轮 ask_human 不清空 unanimousMembers', () => {
  const solicit = { id: 10, kind: 'solicit', fromMember: null, toMembers: ['e1', 'e2'] };
  const posts = [
    solicit,
    { id: 11, kind: 'reply', fromMember: 'e1', refPostId: 10, sourceRunId: 'run-e1-s2', payload: { action: { action: 'ask_peer', to: ['e2'] } } },
    { id: 12, kind: 'reply', fromMember: 'e2', refPostId: 10, sourceRunId: 'run-e2-s2', payload: { text: 'e2 done' } },
  ];
  const memStore = makeInMemoryPostsStore(posts);

  // 旧段运行中 Run 与轮内 inline:true 子 Run 均不得误判为当前齐卷活跃兄弟
  const caseOnlyStaleAndInline = {
    id: 'case-sib-scope',
    template: 'consult',
    segment: 2,
    runs: [
      { id: 'run-e1-s2', segment: 2, memberId: 'e1', triggerPostId: 10, status: 'completed', input: { phase: 'consult' } },
      { id: 'run-e2-s2', segment: 2, memberId: 'e2', triggerPostId: 10, status: 'completed', input: { phase: 'consult' } },
      { id: 'run-e2-old-s1', segment: 1, memberId: 'e2', triggerPostId: 10, status: 'running', input: { phase: 'consult' } },
      { id: 'run-e2-inline', segment: 2, memberId: 'e2', triggerPostId: 10, status: 'running', input: { phase: 'ask_reply', inline: true } },
    ],
  };
  assert.equal(
    hasOtherActiveConsultSiblings({
      caseRecord: caseOnlyStaleAndInline,
      solicitPost: solicit,
      excludeRunId: 'run-e1-s2',
      store: memStore,
    }),
    false,
  );

  // 同段齐卷队列中真实在途兄弟仍应返回 true
  const caseRealSibling = {
    ...caseOnlyStaleAndInline,
    runs: [
      { id: 'run-e1-s2', segment: 2, memberId: 'e1', triggerPostId: 10, status: 'completed', input: { phase: 'consult' } },
      { id: 'run-e2-s2-running', segment: 2, memberId: 'e2', triggerPostId: 10, status: 'running', input: { phase: 'consult' } },
    ],
  };
  assert.equal(
    hasOtherActiveConsultSiblings({
      caseRecord: caseRealSibling,
      solicitPost: solicit,
      excludeRunId: 'run-e1-s2',
      store: memStore,
    }),
    true,
  );

  // R3 #4：同轮 s1 显式 complete 后 s2 发出 ask_human，重建同轮 unanimousMembers 不得清空 s1 票
  const salonPosts = [
    { id: 1, kind: 'solicit', payload: { round: 1 } },
    { id: 2, kind: 'reply', fromMember: 's1', sourceRunId: 'r-s1', payload: { action: { action: 'complete', implicit: false } } },
    { id: 3, kind: 'reply', fromMember: 's2', sourceRunId: 'r-s2-ask', payload: { action: { action: 'ask_human', question: '确认细节?' } } },
  ];
  const salonStore = {
    posts: {
      ...makeInMemoryPostsStore(salonPosts).posts,
      getPostById: (id) => salonPosts.find((p) => p.id === id) ?? null,
    },
  };
  const salonCase = {
    id: 'case-salon-unanimous',
    runs: [
      { id: 'r-s1', memberId: 's1', status: 'completed', triggerPostId: 1, input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn', round: 1 } } },
      { id: 'r-s2-ask', memberId: 's2', status: 'completed', triggerPostId: 1, input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn', round: 1 } } },
    ],
  };
  const votes = computeSalonRoundUnanimousMembers(
    salonCase,
    { kind: 'salon', end: 'unanimous', participants: [{ id: 's1' }, { id: 's2' }] },
    1,
    salonStore,
  );
  assert.deepEqual(votes, ['s1']);
});

test('R5 #1/#3：evaluateGatherStatus 忽略旧段交棒准备标记；computeNextSalonRoundAfterBlindGather 基于历史最大轮次递增', () => {
  const solicit = { id: 10, kind: 'solicit', fromMember: null, toMembers: ['e1', 'e2'] };
  const posts = [
    solicit,
    { id: 11, kind: 'reply', fromMember: 'e1', refPostId: 10, sourceRunId: 'run-e1-s2', payload: { text: 'e1 ok' } },
    { id: 12, kind: 'reply', fromMember: 'e2', refPostId: 10, sourceRunId: 'run-e2-s1', payload: { action: { action: 'handover', to: 'e3' } } },
  ];
  const gStaleHo = evaluateGatherStatus(
    {
      id: 'case-ho-seg',
      template: 'consult',
      segment: 2,
      runs: [
        { id: 'run-e1-s2', segment: 2, memberId: 'e1', triggerPostId: 10, status: 'completed', result: {} },
        { id: 'run-e2-s1', segment: 1, memberId: 'e2', triggerPostId: 10, status: 'completed', result: {} },
      ],
    },
    solicit,
    makeInMemoryPostsStore(posts),
    { isHandoverPending: (runId) => runId === 'run-e2-s1' },
  );
  assert.equal(gStaleHo.anyInFlight, false, '旧段交棒准备标记不得在当前段齐卷中计为 in_flight');
  assert.equal(gStaleHo.allRepliesPresent, false);

  assert.equal(computeNextSalonRoundAfterBlindGather({ id: 'c0', runs: [] }), 2);
  assert.equal(
    computeNextSalonRoundAfterBlindGather({
      id: 'c1',
      runs: [
        { id: 'r1', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn', round: 1 } } },
        { id: 'r2', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn', round: 2 } } },
      ],
    }),
    3,
  );
});
