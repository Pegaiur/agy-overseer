// tests/unit/sidecar/gather-eval.test.mjs — resolveConsultFinalReplyForMember 纯多跳链路追踪与环路守卫单测（零 SQLite/引擎）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConsultFinalReplyForMember } from '../../../src/sidecar/advance-gather-eval.mjs';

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
