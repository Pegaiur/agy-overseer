// tests/unit/protocol/protocol-w1a.test.ts — Wave 1A 协议核心跨平台纯单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONVERSATION_ID_PATTERN,
  CONVERGED_EXIT_REASON_SET,
  ContractError,
  ERROR_CODES,
  FAULT_EXIT_REASON_SET,
  INTERRUPTED_EXIT_REASON_SET,
  MAX_CONVERSATION_ID_LENGTH,
  POST_KINDS,
  PROTOCOL_EXIT_ANCHOR_KEYS,
  PROTOCOL_EXIT_FACT_KEYS,
  PUBLIC_ERROR_CODES,
  WAIT_STATES,
  assertOptionalConversationId,
  buildMcpErrorResultBranch,
  buildProtocolExitEnvelope,
  buildProtocolExitFact,
  canonicalIntent,
  classifyExitReason,
  computeProtocolSuggestedActions,
  decideSingleSettlement,
  extractActorConversationId,
  formatReasonLabel,
  isLegacyCompatibleCanonicalIntent,
  lookupCaseExitReasonLabel,
  lookupControlReasonLabel,
  lookupDeliveryReasonLabel,
  lookupReasonLabel,
  lookupReviewBasisUnavailableReasonLabel,
  lookupRunReasonLabel,
  mapToPublicErrorCode,
  normalizeSingleDispatch,
  resolveUnsettledStopReason,
  sanitizeConversationId,
  upgradeLegacyExitFactToProtocol,
} from '@ovsr/protocol';
import * as protocolUi from '@ovsr/protocol/ui';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';

test('公开 11 错误码、映射与封闭 14 字段 buildMcpErrorResultBranch', () => {
  assert.equal(Object.keys(PUBLIC_ERROR_CODES).length, 11);
  assert.equal(mapToPublicErrorCode(ERROR_CODES.INVALID_ARGUMENT), 'INVALID_INPUT');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.SIDECAR_UNAVAILABLE), 'SIDECAR_OFFLINE');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.SIDECAR_PROTOCOL), 'SIDECAR_OFFLINE');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.INSTANCE_MISMATCH), 'STALE_CONTROL');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.WRITE_UNCERTAIN), 'INTERNAL_ERROR');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.DEADLINE_EXCEEDED), 'INTERNAL_ERROR');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.CANCELLED), 'STALE_CONTROL');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.RECURSION_BLOCKED), 'UNSUPPORTED');
  assert.equal(mapToPublicErrorCode(ERROR_CODES.BUSY), 'BUSY');

  const branch = buildMcpErrorResultBranch({
    code: ERROR_CODES.BUSY,
    message: '工作区正忙',
    next: '稍后重试或查询状态',
    requestId: 'req-1',
    reason: 'workspace_busy',
    projectId: 'proj-1',
    checkoutRoot: 'C:/repo',
    accepted: false,
    candidates: ['a', 'a', 'b'],
    conflictingRunIds: ['run-1', 'run-1'],
    conflictingCaseIds: ['case-1', 'case-2', 'case-1'],
    alternatives: ['read-only'],
    suggestedActions: ['wait', 'wait', 'invalid_action', 'query_status', 'stop', 'release'],
    unresolvedRunIds: ['run-u1'],
    ...({ leakedSecret: 'nope', preview: 'bad' } as Record<string, unknown>),
  });

  const keys = Object.keys(branch);
  assert.equal(keys.length, 14);
  assert.equal('leakedSecret' in branch, false);
  assert.equal('preview' in branch, false);
  assert.deepEqual(branch.candidates, ['a', 'b']);
  assert.deepEqual(branch.conflictingRunIds, ['run-1']);
  assert.deepEqual(branch.conflictingCaseIds, ['case-1', 'case-2']);
  assert.deepEqual(branch.suggestedActions, ['wait', 'query_status', 'stop']);
  assert.deepEqual(branch.unresolvedRunIds, ['run-u1']);
});

test('ProtocolExitFact 严格白名单键剥离正文/路径/预览/问题且 ProtocolExitEnvelope 区分闭案空动作与未释放 unknown', () => {
  assert.equal(POST_KINDS.length, 7);
  const fact = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: {
      stage: 'single',
      sourceRunId: 'run-1',
      questionPostIds: [12, 12],
      askerMemberIds: ['m1', 'm1'],
      ...({
        body: 'secret text',
        path: 'C:/secret',
        preview: 'snippet',
        question: 'what should I do?',
      } as Record<string, unknown>),
    },
  });

  for (const key of Object.keys(fact)) {
    assert.ok((PROTOCOL_EXIT_FACT_KEYS as readonly string[]).includes(key), `越界键：${key}`);
  }
  for (const key of Object.keys(fact.anchor)) {
    assert.ok((PROTOCOL_EXIT_ANCHOR_KEYS as readonly string[]).includes(key), `越界 anchor 键：${key}`);
  }
  assert.equal('body' in fact.anchor, false);
  assert.equal('path' in fact.anchor, false);
  assert.equal('preview' in fact.anchor, false);
  assert.equal('question' in fact.anchor, false);
  assert.deepEqual(fact.anchor.questionPostIds, [12]);
  assert.deepEqual(fact.anchor.askerMemberIds, ['m1']);

  // waiting + 未释放 unknown -> release 置首且 <=3
  const envWaiting = buildProtocolExitEnvelope({
    fact,
    caseState: 'waiting',
    segment: 1,
    revision: 2,
    activeRunCount: 0,
    unresolvedRunIds: ['run-u1', 'run-u1'],
  });
  assert.equal(envWaiting.class, 'needs_ruling');
  assert.deepEqual(envWaiting.unresolvedRunIds, ['run-u1']);
  assert.deepEqual(envWaiting.suggestedActions, ['release', 'step', 'close']);

  // waiting + converged + single_completed -> 保留 ['close', 'step']（严禁仅凭 converged 清空动作）
  const waitingConverged = buildProtocolExitFact({
    class: 'converged',
    reason: 'single_completed',
    anchor: { stage: 'rework', cycle: 1, sourceRunId: 'run-2', deliveryPostId: 20 },
  });
  assert.deepEqual(
    computeProtocolSuggestedActions({ exit: waitingConverged, caseState: 'waiting' }),
    ['close', 'step'],
  );

  // closed 且无未释放 unknown -> 恒返 []
  const envClosed = buildProtocolExitEnvelope({
    fact: waitingConverged,
    caseState: 'closed',
    segment: 1,
    revision: 2,
    activeRunCount: 0,
  });
  assert.deepEqual(envClosed.suggestedActions, []);

  // closed 但存在未释放 unknown -> 保留 unresolvedRunIds 且仅返 ['release']（绝不返 close/resume）
  const envClosedUnresolved = buildProtocolExitEnvelope({
    fact: waitingConverged,
    caseState: 'closed',
    segment: 1,
    revision: 2,
    activeRunCount: 0,
    unresolvedRunIds: ['run-u2', 'run-u2'],
  });
  assert.deepEqual(envClosedUnresolved.unresolvedRunIds, ['run-u2']);
  assert.deepEqual(envClosedUnresolved.suggestedActions, ['release']);
});

test('canonicalIntent 确定性递归排序、数组保序、剥离展示字段并严格区分 ephemeral 三态', () => {
  const baseA = canonicalIntent({
    action: 'start',
    template: 'single',
    z: 1,
    a: { d: 2, c: [3, 1, 2] },
    actorSubject: 'user-a',
    conversationId: 'conv-1',
    wait: true,
    title: 'Title A',
    cwd: 'C:/repo/a',
    projectId: 'proj-a',
  });
  const baseB = canonicalIntent({
    a: { c: [3, 1, 2], d: 2 },
    z: 1,
    template: 'single',
    action: 'start',
    actorSubject: 'user-b',
    conversationId: 'conv-2',
    waitMs: 5000,
    title: 'Title B',
    targetPath: 'C:/repo/b',
    projectId: 'proj-b',
  });
  assert.equal(baseA, baseB);

  const reorderedArr = canonicalIntent({
    action: 'start',
    template: 'single',
    z: 1,
    a: { d: 2, c: [1, 3, 2] },
  });
  assert.notEqual(baseA, reorderedArr, '数组顺序必须保留');

  const omitted = canonicalIntent({ action: 'start', brief: 'hi' });
  const explicitFalse = canonicalIntent({ action: 'start', brief: 'hi', ephemeral: false });
  const explicitTrue = canonicalIntent({ action: 'start', brief: 'hi', ephemeral: true });
  assert.notEqual(omitted, explicitFalse);
  assert.notEqual(omitted, explicitTrue);
  assert.notEqual(explicitFalse, explicitTrue);
});

test('normalizeSingleDispatch 归一化 single 派发（implement->write 其余 read）', () => {
  const impl = normalizeSingleDispatch({
    brief: '实现功能',
    purpose: 'implement',
    adapter: 'codex-gpt',
    ephemeral: true,
  });
  assert.equal(impl.action, 'start');
  assert.equal(impl.template, 'single');
  assert.equal(impl.maxRuns, 1);
  assert.equal(impl.maxReworks, 0);
  assert.equal(impl.access, 'write');
  assert.equal(impl.ephemeralTriState, 'ephemeral');
  assert.deepEqual(impl.member, {
    id: 'm1',
    role: 'worker',
    adapter: 'codex-gpt',
    purpose: 'implement',
    access: 'write',
    inlinePeer: false,
  });

  const review = normalizeSingleDispatch({ brief: '审查代码', purpose: 'review', ephemeral: false });
  assert.equal(review.access, 'read');
  assert.equal(review.member.access, 'read');
  assert.equal(review.ephemeralTriState, 'persistent');

  const consult = normalizeSingleDispatch({ brief: '咨询架构' });
  assert.equal(consult.access, 'read');
  assert.equal(consult.ephemeralTriState, 'unspecified');
});

test('decideSingleSettlement 覆盖全部单任务结算、锚点装配与结算期间停止分支', () => {
  // completed 无动作 / 合法 complete -> closed / converged / single_completed + 关联有效 deliveryPostId
  const ok1 = decideSingleSettlement({ runId: 'r1', memberId: 'm1', runStatus: 'completed', deliveryPostId: 10 });
  assert.equal(ok1.nextCaseState, 'closed');
  assert.equal(ok1.exitClass, 'converged');
  assert.equal(ok1.reason, 'single_completed');
  assert.deepEqual(ok1.exit, {
    class: 'converged',
    reason: 'single_completed',
    anchor: { stage: 'single', sourceRunId: 'r1', deliveryPostId: 10 },
  });

  const ok2 = decideSingleSettlement({
    runId: 'r1',
    runStatus: 'completed',
    ovsrAction: { action: 'complete', outcome: 'changed', valid: true },
    stoppedDuringSettlement: true,
    deliveryPostId: 11,
  });
  assert.equal(ok2.nextCaseState, 'closed', '结算期间收到停止但合法完成仍可关闭');
  assert.equal(ok2.exitClass, 'converged');
  assert.equal(ok2.reason, 'single_completed');
  assert.equal(ok2.stoppedDuringSettlement, true);
  assert.equal(ok2.exit.anchor.deliveryPostId, 11);

  // cancelled_before_send -> closed / interrupted / cancelled_before_send
  const cbs = decideSingleSettlement({
    runId: 'r2',
    runStatus: 'cancelled',
    runReason: 'cancelled_before_send',
  });
  assert.equal(cbs.nextCaseState, 'closed');
  assert.equal(cbs.exitClass, 'interrupted');
  assert.equal(cbs.reason, 'cancelled_before_send');
  assert.equal(cbs.exit.anchor.stage, 'single');
  assert.equal(cbs.exit.anchor.sourceRunId, 'r2');

  // ask_human -> waiting / needs_ruling / ask_human（挂 questionPostIds & askerMemberIds，不挂归档 deliveryPostId）
  const ask = decideSingleSettlement({
    runId: 'r3',
    memberId: 'm1',
    runStatus: 'completed',
    ovsrAction: { action: 'ask_human', question: '请确认方向', valid: true },
    deliveryPostId: 12,
    questionPostId: 13,
  });
  assert.equal(ask.nextCaseState, 'waiting');
  assert.equal(ask.exitClass, 'needs_ruling');
  assert.equal(ask.reason, 'ask_human');
  assert.deepEqual(ask.exit.anchor, {
    stage: 'single',
    sourceRunId: 'r3',
    questionPostIds: [13],
    askerMemberIds: ['m1'],
  });

  const badAct = decideSingleSettlement({
    runId: 'r4',
    runStatus: 'completed',
    ovsrAction: { action: 'complete', outcome: 'C:/example/report.txt', valid: false },
    deliveryPostId: 14,
  });
  assert.equal(badAct.nextCaseState, 'waiting');
  assert.equal(badAct.exitClass, 'needs_ruling');
  assert.equal(badAct.reason, 'invalid_action');
  assert.equal(badAct.exit.anchor.deliveryPostId, undefined);
  assert.equal(JSON.stringify(badAct.exit).includes('C:/example/report.txt'), false);

  // 未验证非枚举 outcome（即使未显式传 valid: false）同样归 invalid_action 且剥离原始文本
  const unverifiedOutcome = decideSingleSettlement({
    runId: 'r4b',
    runStatus: 'completed',
    ovsrAction: { action: 'complete', outcome: 'C:/example/report.txt' },
  });
  assert.equal(unverifiedOutcome.reason, 'invalid_action');
  assert.equal(JSON.stringify(unverifiedOutcome.exit).includes('C:/example/report.txt'), false);

  // blocked / failed / unknown -> waiting / fault / run_<status>
  for (const st of ['blocked', 'failed', 'unknown'] as const) {
    const res = decideSingleSettlement({ runId: `r-${st}`, runStatus: st, deliveryPostId: 99 });
    assert.equal(res.nextCaseState, 'waiting');
    assert.equal(res.exitClass, 'fault');
    assert.equal(res.reason, `run_${st}`);
    assert.equal(res.exit.anchor.deliveryPostId, undefined);
    assert.equal(res.exit.anchor.sourceRunId, `r-${st}`);
  }

  // unknown 遇 stoppedDuringSettlement: true 严禁被抢占，恒落 waiting / fault / run_unknown 并保留外围 stoppedDuringSettlement 标记
  const unknownDuringStop = decideSingleSettlement({
    runId: 'r-unk-stop',
    runStatus: 'unknown',
    stoppedDuringSettlement: true,
  });
  assert.equal(unknownDuringStop.nextCaseState, 'waiting');
  assert.equal(unknownDuringStop.exitClass, 'fault');
  assert.equal(unknownDuringStop.reason, 'run_unknown');
  assert.equal(unknownDuringStop.stoppedDuringSettlement, true);
  assert.deepEqual(unknownDuringStop.exit, {
    class: 'fault',
    reason: 'run_unknown',
    anchor: { stage: 'single', sourceRunId: 'r-unk-stop' },
  });

  // 普通 cancelled -> waiting / interrupted / run_cancelled
  const cancelled = decideSingleSettlement({
    runId: 'r5',
    runStatus: 'cancelled',
    runReason: 'user_stop',
  });
  assert.equal(cancelled.nextCaseState, 'waiting');
  assert.equal(cancelled.exitClass, 'interrupted');
  assert.equal(cancelled.reason, 'run_cancelled');

  // 结算期间收到停止（非合法完成）-> waiting / interrupted / stopped_during_settlement
  const stopMid = decideSingleSettlement({
    runId: 'r6',
    runStatus: 'failed',
    stoppedDuringSettlement: true,
  });
  assert.equal(stopMid.nextCaseState, 'waiting');
  assert.equal(stopMid.exitClass, 'interrupted');
  assert.equal(stopMid.reason, 'stopped_during_settlement');
  assert.equal(stopMid.stoppedDuringSettlement, true);
});

test('legacy-compat.ts 读边界兼容：历史 exitFact / 缺失出点升格 ProtocolExitFact 与缺失 ephemeralTriState 幂等兼容', () => {
  const legacyWait = upgradeLegacyExitFactToProtocol({ caseReason: 'old_pause_reason' });
  assert.equal(legacyWait.class, 'needs_ruling');
  assert.equal(legacyWait.reason, 'old_pause_reason');
  assert.deepEqual(legacyWait.anchor, { stage: 'single' });

  const upgradedLegacyFault = upgradeLegacyExitFactToProtocol({
    rawExit: { v: 1, exitClass: 'fault', reason: 'run_failed', triggerRunId: 'run-legacy-1' },
    stage: 'single',
  });
  assert.deepEqual(upgradedLegacyFault, {
    class: 'fault',
    reason: 'run_failed',
    anchor: { stage: 'single', sourceRunId: 'run-legacy-1' },
  });

  const unverifiedReview = upgradeLegacyExitFactToProtocol({
    caseReason: 'review_completed',
    stage: 'review',
    allReviewersExplicitlyApproved: false,
  });
  assert.equal(unverifiedReview.class, 'needs_ruling');
  assert.equal(unverifiedReview.reason, 'review_unverified');

  const closedFallback = upgradeLegacyExitFactToProtocol({
    caseReason: null,
    stage: 'single',
    isClosed: true,
    deliveryPostId: 7,
  });
  assert.deepEqual(closedFallback, {
    class: 'converged',
    reason: 'closed',
    anchor: { stage: 'single', deliveryPostId: 7 },
  });

  const legacyStored = JSON.stringify({ action: 'start', brief: 'hello' });
  const incomingUnspecified = canonicalIntent({ action: 'start', brief: 'hello' });
  const incomingPersistent = canonicalIntent({ action: 'start', brief: 'hello', ephemeral: false });
  const incomingEphemeral = canonicalIntent({ action: 'start', brief: 'hello', ephemeral: true });

  assert.equal(isLegacyCompatibleCanonicalIntent(legacyStored, incomingUnspecified), true);
  assert.equal(isLegacyCompatibleCanonicalIntent(legacyStored, incomingPersistent), true);
  assert.equal(isLegacyCompatibleCanonicalIntent(legacyStored, incomingEphemeral), false);
});

test('conversation-id.ts 单源归一化/写边界校验与写工具 Schema pattern 双向一致', () => {
  assert.equal(MAX_CONVERSATION_ID_LENGTH, 256);
  const ascii256 = 'a'.repeat(256);
  const cjk256 = '中'.repeat(256);
  const emoji129 = '🚀'.repeat(129);
  const emoji256 = '🚀'.repeat(256);

  // 工具 Schema 同步：dispatch(create/continue) / case(open) / submit_wait(create/continue/open) 共享单源 pattern 且无冲突的原始串 minLength/maxLength
  const defs = new Map(buildCanonicalToolDefinitions('next').map((t) => [t.name, t.inputSchema]));
  const propsOf = (b: Record<string, unknown>) =>
    (b['properties'] ?? {}) as Record<string, Record<string, unknown>>;
  const reqOf = (b: Record<string, unknown>) => (b['required'] ?? []) as readonly string[];
  const dispatchBranches = (defs.get('overseer_dispatch')?.oneOf ?? []) as Array<Record<string, unknown>>;
  const dispatchCreate = dispatchBranches.find((b) => !propsOf(b)['action'] && !reqOf(b).includes('workerId'));
  const dispatchContinue = dispatchBranches.find((b) => !propsOf(b)['action'] && reqOf(b).includes('workerId'));
  const caseOpen = ((defs.get('overseer_case')?.oneOf ?? []) as Array<Record<string, unknown>>).find(
    (b) => propsOf(b)['action']?.['const'] === 'open',
  );
  const submitWaitBranches = (defs.get('overseer_submit_wait')?.oneOf ?? []) as Array<Record<string, unknown>>;
  assert.equal(submitWaitBranches.length, 4, 'overseer_submit_wait 应为 4 个动作分支');
  const writeSchemas: Array<Record<string, unknown> | undefined> = [
    dispatchCreate ? propsOf(dispatchCreate)['conversationId'] : undefined,
    dispatchContinue ? propsOf(dispatchContinue)['conversationId'] : undefined,
    caseOpen ? propsOf(caseOpen)['conversationId'] : undefined,
  ];
  for (const branch of submitWaitBranches) {
    if (propsOf(branch)['action']?.['const'] === 'step') continue;
    writeSchemas.push(propsOf(branch)['conversationId']);
  }
  assert.equal(writeSchemas.length, 6, '应覆盖 dispatch(create/continue)、case(open) 及 submit_wait 对应 3 分支');
  for (const [idx, schema] of writeSchemas.entries()) {
    assert.equal(schema?.['type'], 'string', `写入口 #${idx} conversationId.type 须为 string`);
    assert.equal(schema?.['pattern'], CONVERSATION_ID_PATTERN, `写入口 #${idx} 须共享单源 CONVERSATION_ID_PATTERN`);
    assert.equal(schema?.['minLength'], undefined, `写入口 #${idx} 不得设与 trim 语义冲突的 minLength`);
    assert.equal(schema?.['maxLength'], undefined, `写入口 #${idx} 不得设与 trim 语义冲突的 maxLength`);
  }

  const queryConv = (defs.get('overseer_query')?.properties as Record<string, Record<string, unknown>>)?.[
    'conversationId'
  ];
  assert.equal(queryConv?.['maxLength'], undefined, 'query 筛选入参不得限制 maxLength 以兼容历史超长记录');
  assert.equal(queryConv?.['pattern'], undefined, 'query 筛选入参不得限制 pattern 以兼容历史脏值筛选');

  // Schema（JSON Schema ECMA-262 /u 语义）与运行时双向一致性矩阵
  const schemaRe = new RegExp(CONVERSATION_ID_PATTERN, 'u');
  const schemaAccepts = (v: unknown): boolean => typeof v === 'string' && schemaRe.test(v);

  const validCases: Array<{ raw: string; normalized: string }> = [
    { raw: '  conv-ok-1  ', normalized: 'conv-ok-1' },
    { raw: `  ${ascii256}  `, normalized: ascii256 },
    { raw: cjk256, normalized: cjk256 },
    { raw: emoji129, normalized: emoji129 },
    { raw: emoji256, normalized: emoji256 },
    { raw: `  ${emoji256}  `, normalized: emoji256 },
    { raw: '\u3000conv-unicode-ws\u00a0', normalized: 'conv-unicode-ws' },
  ];
  for (const { raw, normalized } of validCases) {
    assert.equal(schemaAccepts(raw), true, `Schema 须接受合法值 ${JSON.stringify(raw).slice(0, 40)}`);
    assert.equal(sanitizeConversationId(raw), normalized);
    assert.equal(assertOptionalConversationId(raw, 'conversationId'), normalized);
  }

  const invalidCases: unknown[] = [
    '',
    '   ',
    '\u3000',
    'a'.repeat(257),
    `  ${'a'.repeat(257)}  `,
    '中'.repeat(257),
    '🚀'.repeat(257),
    'bad id',
    'bad\u3000id',
    'bad\tid',
    '\tconv-lead-tab',
    'conv-trail-nl\n',
    'bad\nid',
    'bad\x00id',
    'bad\x7fid',
    'bad\x85id',
    42,
    null,
  ];
  for (const bad of invalidCases) {
    assert.equal(schemaAccepts(bad), false, `Schema 须拒绝非法值 ${JSON.stringify(bad).slice(0, 40)}`);
    assert.equal(sanitizeConversationId(bad), undefined);
    assert.throws(
      () => assertOptionalConversationId(bad, 'conversationId'),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'invalid_conversation_id',
      `非法 conversationId=${JSON.stringify(bad)} 必须触发 INVALID_INPUT/invalid_conversation_id`,
    );
  }
  assert.equal(assertOptionalConversationId(undefined), undefined);

  // extractActorConversationId：永不抛错，缺省/空白/非法统一返回 null
  assert.equal(extractActorConversationId(undefined), null);
  assert.equal(extractActorConversationId({}), null);
  assert.equal(extractActorConversationId({ conversationId: '   ' }), null);
  assert.equal(extractActorConversationId({ conversationId: 'bad id' }), null);
  assert.equal(extractActorConversationId({ conversationId: '  conv-actor  ' }), 'conv-actor');
});

test('Wave 1：resolveUnsettledStopReason 三态优先级、单源 reasons.ts 字典与 @ovsr/protocol/ui 安全边界', () => {
  // 1. resolveUnsettledStopReason 严格优先级：residualRisk > stopErrored ? stop_failed : stop_proof_incomplete
  assert.equal(
    resolveUnsettledStopReason({ residualRisk: 'descendants_unverified', stopErrored: true }),
    'descendants_unverified',
  );
  assert.equal(
    resolveUnsettledStopReason({ residualRisk: '  kill_timeout  ', stopErrored: false }),
    'kill_timeout',
  );
  assert.equal(
    resolveUnsettledStopReason({ residualRisk: null, stopErrored: true }),
    'stop_failed',
  );
  assert.equal(
    resolveUnsettledStopReason({ residualRisk: '   ', stopErrored: true }),
    'stop_failed',
  );
  assert.equal(
    resolveUnsettledStopReason({ residualRisk: null, stopErrored: false }),
    'stop_proof_incomplete',
  );
  assert.equal(resolveUnsettledStopReason({}), 'stop_proof_incomplete');

  // 2. 跨层原因字典覆盖此前漏配码与历史只读别名，且保留展示域差异
  const mustExistRunOrControl = [
    'missing_stop_reason',
    'model_unavailable',
    'readonly_policy_downgrade_failed',
    'image_unsupported',
    'invalid_image',
    'adapter_start_error',
    'launch_failed',
    'stop_failed',
    'stop_proof_incomplete',
    'write_uncertain',
    'revision_mismatch',
    'unresolved_runs',
    'PEER_TIMEOUT',
    'PEER_CANCELLED',
    'PARENT_STOPPED',
    'peer_client_disconnected',
    'query_timeout',
    'final_verify_timeout',
    'process_exit_unverified',
    'unsettled_process',
    'unresolved_unknown_runs',
  ] as const;
  for (const code of mustExistRunOrControl) {
    const label = lookupReasonLabel(code);
    assert.ok(label && label.length > 0, `reasons.ts 必须覆盖原因码：${code}`);
  }
  assert.equal(lookupCaseExitReasonLabel('ask_human'), '等待人工回复');
  assert.equal(lookupDeliveryReasonLabel('ask_human'), '触发人工介入');
  assert.equal(lookupCaseExitReasonLabel('invalid_action'), '结束动作格式无效');
  assert.equal(lookupDeliveryReasonLabel('invalid_action'), '结束动作非法');
  assert.ok(lookupReviewBasisUnavailableReasonLabel('missing_baseline_commit'));
  assert.equal(lookupReviewBasisUnavailableReasonLabel('unknown_basis_code'), null);
  assert.equal(lookupControlReasonLabel('revision_mismatch'), '协作版本（revision）已变更，请刷新后重试');
  assert.equal(lookupRunReasonLabel('missing_stop_reason'), '协议响应缺少终帧 stopReason');
  assert.equal(formatReasonLabel('custom_unknown_code'), 'custom_unknown_code');

  // 3. classifyExitReason 与 reasons.ts 分类集合同源（含 standby_ready 收敛分类、WAIT_STATES 5 态与历史 awaiting_human 标签保留）
  assert.deepEqual(WAIT_STATES, ['pending', 'settled', 'standby', 'superseded', 'error']);
  assert.ok(CONVERGED_EXIT_REASON_SET.has('review_approved'));
  assert.ok(CONVERGED_EXIT_REASON_SET.has('standby_ready'));
  assert.ok(INTERRUPTED_EXIT_REASON_SET.has('stopped_during_settlement'));
  assert.ok(FAULT_EXIT_REASON_SET.has('workspace_busy'));
  assert.equal(classifyExitReason('review_approved'), 'converged');
  assert.equal(classifyExitReason('standby_ready'), 'converged');
  assert.equal(classifyExitReason('stopped_during_settlement'), 'interrupted');
  assert.equal(classifyExitReason('workspace_busy'), 'fault');
  assert.equal(classifyExitReason('ask_human'), 'needs_ruling');
  assert.equal(lookupCaseExitReasonLabel('standby_ready'), '查询席已待命');
  assert.equal(lookupCaseExitReasonLabel('awaiting_human'), '等待人工决策');

  // 4. @ovsr/protocol/ui 仅暴露浏览器安全标签查询函数，严禁带入服务端集合与停稳函数
  assert.equal(typeof protocolUi.lookupReasonLabel, 'function');
  assert.equal(typeof protocolUi.lookupCaseExitReasonLabel, 'function');
  assert.equal(typeof protocolUi.lookupRunReasonLabel, 'function');
  assert.equal(typeof protocolUi.lookupDeliveryReasonLabel, 'function');
  assert.equal(typeof protocolUi.lookupReviewBasisUnavailableReasonLabel, 'function');
  assert.equal(typeof protocolUi.lookupControlReasonLabel, 'function');
  assert.equal(typeof protocolUi.formatReasonLabel, 'function');
  assert.equal('resolveUnsettledStopReason' in protocolUi, false);
  assert.equal('CONVERGED_EXIT_REASON_SET' in protocolUi, false);
  assert.equal('INTERRUPTED_EXIT_REASON_SET' in protocolUi, false);
  assert.equal('FAULT_EXIT_REASON_SET' in protocolUi, false);
});
