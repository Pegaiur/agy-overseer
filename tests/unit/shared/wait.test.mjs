// tests/unit/shared/wait.test.mjs — 纯跨平台 wait 契约、Schema、目标去重、预算与结果归类单测（零 sqlite/http/child_process）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  NEXT_HINTS,
  OPS,
  OVERSEER_VERSION,
  READ_OPS,
  TOOL_DEFS,
  WRITE_OPS,
  canonicalJson,
  extractContractErrorDetails,
} from '../../../src/shared/contract.mjs';
import { EXIT_CLASSES, PROTOCOL_STAGES, SUGGESTED_ACTIONS } from '../../../src/shared/primitives.mjs';
import {
  sanitizeBlockingBlind,
  sanitizeCompactExit,
  sanitizeSafeRunIdList,
} from '../../../src/shared/protocol.mjs';
import {
  MCP_WAIT_OPS,
  MCP_WAIT_READ_OPS,
  MCP_WAIT_WRITE_OPS,
  SUBMIT_WAIT_RESULT_SCHEMA,
  WAIT_DEFAULT_TIMEOUT_SEC,
  WAIT_HARD_BUDGET_MS,
  WAIT_INPUT_SCHEMA,
  WAIT_RESULT_SCHEMA,
  WAIT_STATES,
  WAIT_TOOL_DEFS,
  buildNextWait,
  computeWaitBudgets,
  parseSubmitWaitInput,
  parseWaitId,
  parseWaitInput,
  remainingBudgetMs,
} from '../../../src/shared/wait.mjs';

test('1. 零扩容契约守卫：OPS 保持 8 项、TOOL_DEFS 10 项且 wait/submit_wait Schema 同构封闭', () => {
  assert.equal(typeof OVERSEER_VERSION, 'string');
  assert.ok(OVERSEER_VERSION.length > 0);
  assert.equal(OPS.length, 8);
  assert.equal(READ_OPS.length, 4);
  assert.equal(WRITE_OPS.length, 4);
  assert.deepEqual(MCP_WAIT_READ_OPS, ['wait']);
  assert.deepEqual(MCP_WAIT_WRITE_OPS, ['submit_wait']);
  assert.deepEqual(MCP_WAIT_OPS, ['wait', 'submit_wait']);
  for (const op of MCP_WAIT_OPS) {
    assert.equal(OPS.includes(op), false, `IPC OPS 严禁包含 ${op}`);
  }

  assert.equal(TOOL_DEFS.length, 10);
  assert.equal(WAIT_TOOL_DEFS.length, 2);
  const findWaitTool = (name) => WAIT_TOOL_DEFS.find((def) => def.name === name);
  const waitToolDef = TOOL_DEFS.find((def) => def.name === 'overseer_wait');
  const submitWaitToolDef = TOOL_DEFS.find((def) => def.name === 'overseer_submit_wait');
  assert.ok(waitToolDef, 'TOOL_DEFS 应包含 overseer_wait');
  assert.ok(submitWaitToolDef, 'TOOL_DEFS 应包含 overseer_submit_wait');
  assert.equal(waitToolDef, findWaitTool('overseer_wait'));
  assert.equal(submitWaitToolDef, findWaitTool('overseer_submit_wait'));

  // 独立输出 Schema 与 contract.mjs NEXT_HINTS 对齐，且不含历史废弃字段
  assert.deepEqual(WAIT_RESULT_SCHEMA.oneOf[1].properties.error.properties.next.enum, [...NEXT_HINTS]);
  assert.deepEqual(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[1].properties.error.properties.next.enum, [...NEXT_HINTS]);
  assert.equal(WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.tool.const, 'overseer_wait');
  assert.equal(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.tool.const, 'overseer_submit_wait');

  for (const schema of [WAIT_RESULT_SCHEMA, SUBMIT_WAIT_RESULT_SCHEMA]) {
    const dataProps = schema.oneOf[0].properties.data.properties;
    const itemProps = dataProps.items.items.properties;
    assert.equal(Object.hasOwn(itemProps, 'authState'), false, 'items 不得再包含 authState');
    assert.equal(Object.hasOwn(dataProps, 'waitScriptPath'), false, 'data 不得再包含 waitScriptPath');
    assert.equal(Object.hasOwn(dataProps, 'waitScriptHint'), false, 'data 不得再包含 waitScriptHint');
    assert.equal(Object.hasOwn(dataProps.counts.properties, 'unverified'), false, 'counts 不得再包含 unverified');
    assert.deepEqual(itemProps.state.enum, ['pending', 'settled', 'awaiting_human', 'superseded', 'error']);

    const advItems = dataProps.advisories.items;
    assert.equal(advItems.additionalProperties, false);
    assert.deepEqual(advItems.required, ['code', 'projectIds']);
    assert.deepEqual(advItems.properties.code.enum, ['active_case_overlap', 'worktree_buffer_full']);
  }

  // overseer_submit_wait 严格为 6 分支，不含 stop/close/archiveGptThread/worktreeCheck/worktreeCoord
  assert.equal(submitWaitToolDef.inputSchema.oneOf.length, 6);
  for (const branch of submitWaitToolDef.inputSchema.oneOf) {
    assert.equal(branch.additionalProperties, false);
    assert.equal(branch.properties.timeoutSec.minimum, 1);
    assert.equal(branch.properties.timeoutSec.maximum, 600);
    assert.equal(branch.properties.timeoutSec.default, 300);
    assert.equal(
      Object.hasOwn(branch.properties.timeoutSec, 'description'),
      false,
      'buildWaitTimeoutSchema 变更不得外溢至 overseer_submit_wait',
    );
    assert.notEqual(branch.properties.action?.const, 'stop');
    assert.notEqual(branch.properties.action?.const, 'close');
    for (const removedField of ['archiveGptThread', 'worktreeCheck', 'worktreeCoord', 'ifHolderUnavailable']) {
      assert.equal(Object.hasOwn(branch.properties, removedField), false);
    }
  }
});

test('2. parseWaitId / computeWaitBudgets / remainingBudgetMs 纯函数边界', () => {
  assert.deepEqual(parseWaitId('case-1.s1'), { caseId: 'case-1', segment: 1 });
  assert.deepEqual(parseWaitId('a.b.c.s12'), { caseId: 'a.b.c', segment: 12 });
  for (const bad of ['', 'case-1', 'case-1.s0', 'case-1.s01', 'case-1.s-1', '.s1', 'case 1.s1', 'case-1.sabc']) {
    assert.equal(parseWaitId(bad), null, `应拒绝非法 waitId：${bad}`);
  }

  const b1 = computeWaitBudgets(1000, 1);
  assert.equal(b1.waitDeadlineMs, 2000);
  assert.equal(b1.hardDeadlineMs, 1000 + WAIT_HARD_BUDGET_MS);
  assert.equal(b1.finalVerifyDeadlineMs, 32_000);
  const b300 = computeWaitBudgets(0, 300);
  assert.equal(b300.finalVerifyDeadlineMs, 330_000);
  const b600 = computeWaitBudgets(0, 600);
  assert.equal(b600.finalVerifyDeadlineMs, 630_000);
  assert.ok(b600.finalVerifyDeadlineMs < b600.hardDeadlineMs);
  assert.equal(remainingBudgetMs(100, 150), -50);
});

test('3. parseWaitInput 去重、双上限、扁平化 targets.items Schema 与非法输入拒绝', () => {
  const w1 = parseWaitInput({
    targets: [
      { kind: 'run', runId: 'r1' },
      { kind: 'run', runId: 'r1' },
      { kind: 'case', caseId: 'c1', waitId: 'c1.s2', segment: 2 },
      { kind: 'case', caseId: 'c1', segment: 2 },
      { kind: 'case', caseId: 'c2' },
    ],
    requestIds: ['req-1', 'req-1'],
  });
  assert.equal(w1.mode, 'any');
  assert.equal(w1.timeoutSec, WAIT_DEFAULT_TIMEOUT_SEC);
  assert.equal(w1.targets.length, 3);
  assert.deepEqual(w1.requestIds, ['req-1']);
  assert.equal(canonicalJson(parseWaitInput(w1)), canonicalJson(w1));

  // 64 条原始重复合并为 1 条合法；65 条原始拒绝；33 条去重拒绝
  const dup64 = Array.from({ length: 64 }, () => ({ kind: 'run', runId: 'r-same' }));
  assert.equal(parseWaitInput({ targets: dup64 }).targets.length, 1);
  assert.throws(
    () => parseWaitInput({ targets: [...dup64, { kind: 'run', runId: 'r-same' }] }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  const uniq33 = Array.from({ length: 33 }, (_, i) => ({ kind: 'run', runId: `r-${i}` }));
  assert.throws(
    () => parseWaitInput({ targets: uniq33 }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // targets.items 扁平化 Schema 与中文说明互引校验
  assert.deepEqual(WAIT_INPUT_SCHEMA.anyOf, [{ required: ['targets'] }, { required: ['requestIds'] }]);
  const waitProps = WAIT_INPUT_SCHEMA.properties;
  assert.equal(waitProps.targets.minItems, 1);
  assert.equal(waitProps.requestIds.minItems, 1);
  const targetItemSchema = waitProps.targets.items;
  assert.equal(targetItemSchema.type, 'object');
  assert.equal(Object.hasOwn(targetItemSchema, 'oneOf'), false, 'targets.items 严禁使用 oneOf');
  assert.equal(Object.hasOwn(targetItemSchema, 'anyOf'), false, 'targets.items 严禁使用 anyOf');
  assert.equal(targetItemSchema.additionalProperties, false);
  assert.deepEqual(targetItemSchema.required, ['kind']);
  assert.deepEqual(Object.keys(targetItemSchema.properties), ['kind', 'runId', 'caseId', 'waitId', 'segment']);
  assert.equal(targetItemSchema.properties.kind.type, 'string');
  assert.deepEqual(targetItemSchema.properties.kind.enum, ['run', 'case']);
  assert.equal(targetItemSchema.properties.runId.minLength, 1);
  assert.equal(targetItemSchema.properties.runId.maxLength, 256);
  assert.equal(targetItemSchema.properties.caseId.minLength, 1);
  assert.equal(targetItemSchema.properties.caseId.maxLength, 256);
  assert.equal(targetItemSchema.properties.waitId.minLength, 1);
  assert.equal(targetItemSchema.properties.waitId.maxLength, 280);
  assert.equal(targetItemSchema.properties.segment.type, 'integer');
  assert.equal(targetItemSchema.properties.segment.minimum, 1);
  assert.equal(waitProps.timeoutSec.minimum, 1);
  assert.equal(waitProps.timeoutSec.maximum, 600);
  assert.equal(waitProps.timeoutSec.default, 300);

  for (const [label, schemaNode] of [
    ['targets', waitProps.targets],
    ['targets.items.kind', targetItemSchema.properties.kind],
    ['targets.items.runId', targetItemSchema.properties.runId],
    ['targets.items.caseId', targetItemSchema.properties.caseId],
    ['targets.items.waitId', targetItemSchema.properties.waitId],
    ['targets.items.segment', targetItemSchema.properties.segment],
    ['requestIds', waitProps.requestIds],
    ['mode', waitProps.mode],
    ['timeoutSec', waitProps.timeoutSec],
  ]) {
    assert.equal(typeof schemaNode.description, 'string', `${label} 必须有中文 description`);
    assert.ok(schemaNode.description.trim().length > 0, `${label}.description 不得为空`);
  }
  assert.ok(waitProps.targets.description.includes('requestIds'));
  assert.ok(waitProps.requestIds.description.includes('targets'));
  for (const field of ['runId', 'caseId', 'segment', 'waitId']) {
    assert.ok(targetItemSchema.properties.kind.description.includes(field));
  }

  for (const badWait of [
    {},
    { targets: [] },
    { requestIds: [] },
    { targets: [], requestIds: ['req-1'] },
    { targets: [{ kind: 'run', runId: 'r1' }], requestIds: [] },
    { targets: [{ kind: 'run' }] },
    { targets: [{ kind: 'run', runId: 'r1', caseId: 'c1' }] },
    { targets: [{ kind: 'run', runId: 'r1', waitId: 'c1.s1' }] },
    { targets: [{ kind: 'run', runId: 'r1', segment: 1 }] },
    { targets: [{ kind: 'case' }] },
    { targets: [{ kind: 'case', segment: 1 }] },
    { targets: [{ kind: 'case', caseId: 'c1', runId: 'r1' }] },
    { targets: [{ kind: 'case', caseId: 'c1', waitId: 'c1.s2', segment: 3 }] },
    { targets: [{ kind: 'case', caseId: 'c1', waitId: 'c2.s1' }] },
    { targets: [{ kind: 'unknown', runId: 'r1' }] },
    { targets: [{ kind: 'run', runId: 'r1', extra: 1 }] },
    { targets: [{ kind: 'run', runId: 'r1' }], timeoutSec: 0 },
    { targets: [{ kind: 'run', runId: 'r1' }], timeoutSec: 601 },
    { targets: [{ kind: 'run', runId: 'r1' }], mode: 'invalid' },
  ]) {
    assert.throws(
      () => parseWaitInput(badWait),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 wait 输入：${JSON.stringify(badWait)}`,
    );
  }
});

test('4. parseSubmitWaitInput 6 分支、ephemeral:false 透传、禁止字段拒绝与 buildNextWait 5 态归类', () => {
  const swDispatch = parseSubmitWaitInput({
    requestId: 'req-d1',
    projectId: 'proj-1',
    profile: 'gpt-expert',
    prompt: 'hello',
    timeoutSec: 120,
  });
  assert.equal(swDispatch.targetOp, 'dispatch');
  assert.equal(swDispatch.timeoutSec, 120);
  assert.equal(
    canonicalJson(parseSubmitWaitInput({ ...swDispatch.innerInput, timeoutSec: swDispatch.timeoutSec })),
    canonicalJson(swDispatch),
  );

  // 回归 B3：默认延后路由校验时保留 ephemeral: false
  const swEphFalse = parseSubmitWaitInput({
    requestId: 'sw-eph-false-1',
    profile: 'worker',
    prompt: '测试透传 ephemeral: false',
    ephemeral: false,
  });
  assert.equal(swEphFalse.targetOp, 'dispatch');
  assert.equal(swEphFalse.innerInput.ephemeral, false);
  assert.equal('ephemeral' in swEphFalse.innerInput, true);

  const swCase = parseSubmitWaitInput({
    action: 'start',
    requestId: 'req-s1',
    projectId: 'proj-1',
    template: 'salon',
    brief: '讨论',
    members: [
      { id: 'a', alias: 'A', profile: 'agy-expert' },
      { id: 'b', alias: 'B', profile: 'gpt-expert' },
    ],
  });
  assert.equal(swCase.targetOp, 'case');
  assert.equal(swCase.timeoutSec, 300);

  for (const badSubmit of [
    { action: 'pause', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'close', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'release', requestId: 'x', caseId: 'c1', expectedRevision: 1, runId: 'r1' },
    { action: 'stop', requestId: 'x', caseId: 'c1', expectedRevision: 1 },
    { action: 'start', requestId: 'x', projectId: 'p', template: 'salon', brief: 'b', members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }], archiveGptThread: true },
    { requestId: 'x', projectId: 'p', profile: 'gpt-expert', prompt: 'hi', archiveGptThread: false },
    { requestId: 'x', projectId: 'p', profile: 'gpt-expert', prompt: 'hi', timeoutSec: 601 },
    { requestId: 'd7-sw-1', projectId: 'proj-1', profile: 'worker', purpose: 'research', isolation: 'direct', sourceRunId: 'old-wt-1', sourceMode: 'changes', worktreeCheck: true, prompt: '已移除字段应被拒' },
  ]) {
    assert.throws(
      () => parseSubmitWaitInput(badSubmit),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝非法 submit_wait 输入：${JSON.stringify(badSubmit)}`,
    );
  }

  // buildNextWait 严格排除 settled/awaiting_human/superseded/error 并锁段号
  assert.deepEqual([...WAIT_STATES], ['pending', 'settled', 'awaiting_human', 'superseded', 'error']);
  const nw = buildNextWait([
    { state: 'settled', nextKind: 'run', runId: 'r-done' },
    { state: 'awaiting_human', nextKind: 'case', caseId: 'c-wait', targetSegment: 1 },
    { state: 'superseded', nextKind: 'case', caseId: 'c-old', targetSegment: 1 },
    { state: 'error', nextKind: 'run', runId: 'r-err' },
    { state: 'pending', nextKind: 'run', runId: 'r-live' },
    { state: 'pending', nextKind: 'case', caseId: 'c-live', targetSegment: 3 },
  ], { mode: 'any', timeoutSec: 60 });
  assert.deepEqual(nw, {
    tool: 'overseer_wait',
    arguments: {
      targets: [
        { kind: 'run', runId: 'r-live' },
        { kind: 'case', caseId: 'c-live', waitId: 'c-live.s3', segment: 3 },
      ],
      mode: 'any',
      timeoutSec: 60,
    },
  });
  const nwAll = buildNextWait([{ state: 'pending', nextKind: 'run', runId: 'r-live' }], { mode: 'all', timeoutSec: 45 });
  assert.equal(nwAll.arguments.mode, 'all');
  assert.equal(nwAll.arguments.timeoutSec, 45);
  assert.equal(
    buildNextWait([{ state: 'awaiting_human', nextKind: 'case', caseId: 'c1', targetSegment: 1 }]),
    null,
  );
});

test('5. wait exit 封闭 Schema 与边界白名单清洗及 extractContractErrorDetails 透传', () => {
  for (const schema of [WAIT_RESULT_SCHEMA, SUBMIT_WAIT_RESULT_SCHEMA]) {
    const itemProps = schema.oneOf[0].properties.data.properties.items.items.properties;
    assert.equal(itemProps.exit.additionalProperties, false);
    assert.deepEqual(itemProps.exit.required, ['class', 'reason']);
    assert.deepEqual(itemProps.exit.properties.class.enum, [...EXIT_CLASSES]);
    assert.deepEqual(itemProps.exit.properties.anchor.properties.stage.enum, [...PROTOCOL_STAGES]);
    assert.equal(itemProps.exit.properties.anchor.additionalProperties, false);
    assert.equal(Object.hasOwn(itemProps.exit.properties.anchor.properties, 'question'), false);
    assert.equal(Object.hasOwn(itemProps.exit.properties.anchor.properties, 'preview'), false);
    assert.deepEqual(itemProps.exit.properties.suggestedActions.items.enum, [...SUGGESTED_ACTIONS]);
    assert.equal(itemProps.exit.properties.suggestedActions.maxItems, 3);
    assert.equal(itemProps.unresolvedRunIds.type, 'array');
  }

  // sanitizeCompactExit：剥离敏感额外字段、拦截跨段串台与非法枚举
  const cleanExit = sanitizeCompactExit(
    {
      class: 'needs_ruling',
      reason: 'ask_human',
      segment: 2,
      revision: 5,
      preview: 'SECRET_PREVIEW',
      anchor: {
        stage: 'review',
        cycle: 1,
        deliveryPostId: 10,
        solicitPostId: 11,
        broadcastPostId: 12,
        questionPostIds: [13, 13],
        askerMemberIds: ['rev-1', 'rev-1'],
        question: 'SECRET_QUESTION',
        reportPath: 'C:\\secret\\report.md',
      },
      suggestedActions: ['resume:rework', 'bogus', 'resume:review', 'close', 'release'],
    },
    { expectedSegment: 2 },
  );
  assert.deepEqual(cleanExit, {
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: {
      stage: 'review',
      cycle: 1,
      deliveryPostId: 10,
      solicitPostId: 11,
      broadcastPostId: 12,
      questionPostIds: [13],
      askerMemberIds: ['rev-1'],
    },
    suggestedActions: ['resume:rework', 'resume:review', 'close'],
  });
  assert.equal(sanitizeCompactExit({ class: 'fault', reason: 'run_failed', segment: 3, anchor: { stage: 'implement' } }, { expectedSegment: 2 }), null);
  assert.equal(sanitizeCompactExit({ class: 'bad', reason: 'run_failed', anchor: { stage: 'implement' } }), null);
  assert.equal(sanitizeCompactExit({ class: 'fault', reason: 'bad reason', anchor: { stage: 'implement' } }), null);
  assert.equal(sanitizeCompactExit({ class: 'fault', reason: 'run_failed', anchor: { stage: 'bad_stage' } }), null);

  assert.deepEqual(
    sanitizeBlockingBlind({ blocked: true, state: 'ready_to_publish', solicitPostId: 7, extra: 'drop' }),
    { blocked: true, state: 'ready_to_publish', solicitPostId: 7 },
  );
  assert.deepEqual(
    sanitizeBlockingBlind({ blocked: false, state: 'unknown_state', solicitPostId: -1 }),
    { blocked: false, state: null, solicitPostId: null },
  );
  assert.deepEqual(
    sanitizeSafeRunIdList(['r-1', 'r-1', '', 'bad id', 'ctrl\n', 42, 'r-2']),
    ['r-1', 'r-2'],
  );

  // extractContractErrorDetails：透传合法 suggestedActions（去重<=3）与 unresolvedRunIds
  assert.deepEqual(
    extractContractErrorDetails({
      reason: 'ruling_direction_required',
      suggestedActions: ['resume:rework', 'invalid', 'resume:review', 'close', 'release'],
      unresolvedRunIds: ['run-u1', 'run-u1', ' ', 'bad run', 'run-u2'],
    }),
    {
      reason: 'ruling_direction_required',
      suggestedActions: ['resume:rework', 'resume:review', 'close'],
      unresolvedRunIds: ['run-u1', 'run-u2'],
    },
  );
  assert.deepEqual(
    extractContractErrorDetails({ suggestedActions: ['invalid'], unresolvedRunIds: ['', 'bad id'] }),
    {},
  );
});
