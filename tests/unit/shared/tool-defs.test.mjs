// tests/unit/shared/tool-defs.test.mjs — TOOL_DEFS 结构/互斥性/MCP 错误分支同构与共享枚举单一真相源测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  MAX_CASE_BRIEF_LEN,
  MAX_CASE_MESSAGE_LEN,
  MAX_CASE_NOTE_LEN,
} from '../../../src/shared/case.mjs';
import {
  ADAPTERS,
  BOARD_URI,
  NEXT_HINTS,
  PROJECTIONS,
  RUN_STATUSES,
  SUBMIT_WAIT_RESULT_SCHEMA,
  TERMINAL_RUN_STATUSES as CONTRACT_TERMINAL_RUN_STATUSES,
  TOOL_DEFS,
  WAIT_RESULT_SCHEMA,
  parseInput,
} from '../../../src/shared/contract.mjs';
import {
  ACTIVE_RUN_STATUSES,
  CASE_PURPOSES,
  CASE_STATES,
  CASE_TEMPLATES,
  DRIVER_STOP_MODES,
  MEMORY_SCOPES,
  POST_KINDS,
  SUGGESTED_ACTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  TERMINAL_RUN_STATUSES,
  isActiveRunStatus,
  isTerminalRunStatus,
} from '../../../src/shared/primitives.mjs';
import { PURPOSES } from '../../../src/shared/validation.mjs';
import { buildMcpErrorResultBranch } from '../../../src/shared/wait-schema.mjs';
import { REGISTERED_DRIVERS, isValidMemoryScope } from '../../../src/shared/workers.mjs';
import { matchesObjectSchema, matchingBranchIndexes } from './_schema.mjs';

test('TOOL_DEFS 暴露 10 个工具，通过 ListToolsResultSchema 且共享 13 字段 MCP 错误分支 Schema', () => {
  assert.deepEqual(
    TOOL_DEFS.map((t) => t.name),
    [
      'overseer_open_board',
      'overseer_dispatch',
      'overseer_case',
      'overseer_query',
      'overseer_stop',
      'overseer_board_list',
      'overseer_board_detail',
      'overseer_open_scene',
      'overseer_wait',
      'overseer_submit_wait',
    ],
  );
  assert.doesNotThrow(() => ListToolsResultSchema.parse({ tools: TOOL_DEFS }));

  const openBoard = TOOL_DEFS.find((t) => t.name === 'overseer_open_board');
  assert.equal(openBoard._meta.ui.resourceUri, BOARD_URI);
  assert.deepEqual(openBoard._meta.ui.visibility, ['model', 'app']);
  const caseTool = TOOL_DEFS.find((t) => t.name === 'overseer_case');
  assert.deepEqual(caseTool._meta.ui.visibility, ['model']);

  const expectedErrBranch = buildMcpErrorResultBranch(NEXT_HINTS);
  const errProps = expectedErrBranch.properties.error.properties;
  assert.equal(Object.keys(errProps).length, 13);
  assert.deepEqual(errProps.suggestedActions.items.enum, [...SUGGESTED_ACTIONS]);
  assert.equal(errProps.suggestedActions.maxItems, 3);
  assert.equal(errProps.unresolvedRunIds.type, 'array');
  assert.equal(errProps.unresolvedRunIds.items.type, 'string');
  assert.deepEqual(WAIT_RESULT_SCHEMA.oneOf[1], expectedErrBranch);
  assert.deepEqual(SUBMIT_WAIT_RESULT_SCHEMA.oneOf[1], expectedErrBranch);
  for (const def of TOOL_DEFS) {
    if (def.name === 'overseer_wait' || def.name === 'overseer_submit_wait') continue;
    assert.deepEqual(def.outputSchema.oneOf[1], expectedErrBranch, `${def.name} 错误分支应与共享辅助一致`);
  }
});

test('overseer_dispatch Schema 四分支严格互斥、支持 sourceMode/ephemeral 并容纳槽位改绑参数', () => {
  const dispatch = TOOL_DEFS.find((t) => t.name === 'overseer_dispatch');
  assert.ok(!dispatch.description.includes('只读调研/终审'));
  for (const keyword of ['includeWorkers', 'worktree', 'BUSY', 'projectPath']) {
    assert.ok(dispatch.description.includes(keyword), `dispatch 描述应提及 ${keyword}`);
  }
  const openScene = TOOL_DEFS.find((t) => t.name === 'overseer_open_scene');
  assert.ok(openScene.description.includes('direct') && openScene.description.includes('worktree'));

  const branches = dispatch.inputSchema.oneOf;
  assert.equal(branches.length, 4);

  assert.equal(branches[0].properties.purpose, undefined);
  assert.equal(branches[0].properties.profile.const, 'gpt-expert');
  assert.deepEqual(branches[0].required, ['requestId', 'profile', 'prompt']);
  assert.ok(branches[0].properties.threadId && branches[0].properties.sourceRunId);
  assert.ok(branches[0].properties.isolation && branches[0].properties.scope && branches[0].properties.imagePaths);
  assert.equal(branches[0].properties.ephemeral?.type, 'boolean');

  assert.deepEqual(branches[1].properties.purpose, { type: 'string', enum: ['research', 'review', 'implement'] });
  assert.equal(branches[1].properties.profile.const, 'gpt-expert');
  assert.deepEqual(branches[1].required, ['requestId', 'purpose', 'prompt']);
  assert.ok(branches[1].properties.threadId && branches[1].properties.sourceRunId);
  assert.ok(branches[1].properties.isolation && branches[1].properties.scope && branches[1].properties.imagePaths);
  assert.equal(branches[1].properties.ephemeral?.type, 'boolean');

  assert.equal(typeof branches[2].properties.profile.pattern, 'string');
  assert.deepEqual(branches[2].properties.purpose.enum, ['research', 'implement', 'review']);
  assert.deepEqual(branches[2].properties.isolation.enum, ['direct', 'worktree']);
  assert.deepEqual(branches[2].required, ['requestId', 'profile', 'prompt']);
  assert.ok(branches[2].properties.threadId && branches[2].properties.ephemeral?.type === 'boolean');
  assert.ok(branches[2].properties.scope && branches[2].properties.imagePaths && branches[2].properties.sourceRunId);

  assert.equal(branches[3].properties.purpose.const, 'implement');
  assert.equal(branches[3].properties.profile, undefined);
  assert.deepEqual(branches[3].properties.isolation.enum, ['direct', 'worktree']);
  assert.deepEqual(branches[3].required, ['requestId', 'purpose', 'prompt']);
  assert.ok(branches[3].properties.scope && branches[3].properties.imagePaths && branches[3].properties.sourceRunId);
  assert.equal(branches[3].properties.threadId, undefined);
  assert.equal(branches[3].properties.ephemeral, undefined);

  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(branches[i].properties.sourceMode?.enum, ['changes']);
  }

  const validSamples = [
    [{ requestId: 'r1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi' }, 0],
    [{ requestId: 'r2', projectPath: 'W:\\dev\\repo', profile: 'gpt-expert', prompt: 'hi', threadId: 't-1', sourceRunId: 'run-0' }, 0],
    [{ requestId: 'r2-rebind', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi', isolation: 'direct', imagePaths: ['a.png'] }, 0],
    [{ requestId: 'sm-1', projectId: 'dev', profile: 'gpt-expert', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' }, 0],
    [{ requestId: 'r3', projectId: 'dev', purpose: 'research', prompt: 'hi' }, 1],
    [{ requestId: 'r4', projectId: 'dev', purpose: 'research', profile: 'gpt-expert', prompt: 'hi' }, 1],
    [{ requestId: 'r5', projectId: 'dev', purpose: 'review', prompt: 'hi' }, 1],
    [{ requestId: 'r6', projectId: 'dev', purpose: 'review', profile: 'gpt-expert', prompt: 'hi', sourceRunId: 'run-0' }, 1],
    [{ requestId: 'r6-rebind', projectId: 'dev', purpose: 'implement', profile: 'gpt-expert', prompt: 'hi', isolation: 'worktree' }, 1],
    [{ requestId: 'sm-2', projectId: 'dev', purpose: 'review', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' }, 1],
    [{ requestId: 'r7', projectId: 'dev', profile: 'worker', prompt: 'hi' }, 2],
    [{ requestId: 'r7b', projectId: 'dev', profile: 'heavy-worker', prompt: 'hi' }, 2],
    [{ requestId: 'r8', projectId: 'dev', profile: 'agy-expert', prompt: 'hi', isolation: 'worktree' }, 2],
    [{ requestId: 'r8c', projectId: 'dev', profile: 'custom-fast', prompt: 'hi' }, 2],
    [{ requestId: 'r8-rebind-review', projectId: 'dev', purpose: 'review', profile: 'worker', prompt: 'hi', threadId: 't-1' }, 2],
    [{ requestId: 'r9', projectId: 'dev', purpose: 'research', profile: 'worker', prompt: 'hi', scope: ['src/a.mjs'] }, 2],
    [{ requestId: 'r10', projectId: 'dev', purpose: 'research', profile: 'agy-expert', prompt: 'hi', imagePaths: ['W:\\imgs\\1.png'] }, 2],
    [{ requestId: 'r11', projectId: 'dev', purpose: 'implement', profile: 'agy-expert', prompt: 'hi', isolation: 'direct' }, 2],
    [{ requestId: 'sm-3', projectId: 'dev', profile: 'worker', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' }, 2],
    [{ requestId: 'r12', projectId: 'dev', purpose: 'implement', prompt: 'hi' }, 3],
    [{ requestId: 'r13', projectId: 'dev', purpose: 'implement', prompt: 'hi', isolation: 'worktree', scope: ['src/a.mjs'] }, 3],
    [{ requestId: 'sm-4', projectId: 'dev', purpose: 'implement', prompt: '盲审', sourceRunId: 'run-wt-1', sourceMode: 'changes' }, 3],
  ];
  for (const [sample, expectedIdx] of validSamples) {
    assert.deepEqual(matchingBranchIndexes(branches, sample), [expectedIdx], `载荷应唯一命中分支 ${expectedIdx}：${JSON.stringify(sample)}`);
  }

  const invalidSamples = [
    { requestId: 'b1', projectId: 'dev', prompt: 'hi' },
    { requestId: 'b-gpt', projectId: 'dev', profile: 'gpt', prompt: 'hi' },
    { requestId: 'b-high', projectId: 'dev', profile: 'helium-high', prompt: 'hi' },
    { requestId: 'b-neon', projectId: 'dev', profile: 'neon-xhigh', prompt: 'hi' },
    { requestId: 'b-med', projectId: 'dev', profile: 'helium-medium', prompt: 'hi' },
    { requestId: 'b-hyd', projectId: 'dev', profile: 'hydrogen-high', prompt: 'hi' },
    { requestId: 'b8', projectId: 'dev', purpose: 'implement', prompt: 'hi', scope: [] },
    { requestId: 'b9', projectId: 'dev', profile: 'worker', prompt: 'hi', isolation: 'bad' },
    { requestId: 'b10', projectId: 'dev', purpose: 'implement', prompt: 'hi', threadId: 't-1' },
    { requestId: 'sm-s1', projectId: 'dev', profile: 'gpt-expert', prompt: 'hi', sourceRunId: 'run-1', sourceMode: 'default' },
    { requestId: 'sm-s2', projectId: 'dev', profile: 'worker', prompt: 'hi', sourceRunId: 'run-1', sourceMode: 123 },
  ];
  for (const sample of invalidSamples) {
    assert.equal(matchingBranchIndexes(branches, sample).length, 0, `非法载荷不得命中任何分支：${JSON.stringify(sample)}`);
  }
});

test('overseer_query / overseer_case / overseer_stop / board_* Schema 结构与分支互斥矩阵', () => {
  // overseer_query（11 视图分支）
  const query = TOOL_DEFS.find((t) => t.name === 'overseer_query');
  assert.ok(query.description.includes('projects') && query.description.includes('reconcile'));
  const queryBranches = query.inputSchema.oneOf;
  assert.equal(queryBranches.length, 11);

  const byView = (v) => queryBranches.find((b) => b.properties.view?.const === v);
  const statusBranch = byView('status');
  const projectsBranch = byView('projects');
  const reconcileBranch = byView('reconcile');
  const listBranch = byView('list');
  const detailBranch = byView('detail');
  const artifactRunBranch = queryBranches.find((b) => b.properties.view?.const === 'artifact' && b.required.includes('runId'));
  const artifactPostBranch = queryBranches.find((b) => b.properties.view?.const === 'artifact' && b.required.includes('postId'));
  const caseStatusBranch = byView('case_status');
  const caseDetailBranch = byView('case_detail');
  const caseListBranch = byView('case_list');

  assert.deepEqual(statusBranch.required, ['view', 'runId']);
  assert.equal(statusBranch.additionalProperties, false);
  assert.deepEqual(projectsBranch.required, ['view']);
  assert.equal(projectsBranch.additionalProperties, false);
  assert.equal(projectsBranch.properties.includeWorkers?.type, 'boolean');
  assert.equal(projectsBranch.properties.includeActivity?.type, 'boolean');
  assert.equal(projectsBranch.properties.projectPath?.type, 'string');
  assert.equal(projectsBranch.properties.worktreeForProjectId, undefined);
  assert.deepEqual(reconcileBranch.required, ['view', 'runId']);
  assert.equal(reconcileBranch.additionalProperties, false);
  assert.deepEqual(caseStatusBranch.required, ['view', 'caseId']);
  assert.deepEqual(caseDetailBranch.required, ['view', 'caseId']);
  assert.deepEqual(caseListBranch.required, ['view']);
  assert.equal(caseListBranch.properties.threadId, undefined);
  assert.ok(artifactRunBranch && artifactPostBranch);
  assert.equal(artifactRunBranch.properties.limit.default, 4096);

  assert.equal(listBranch.properties.limit.default, undefined, 'query.list limit 不得保留无条件 default');
  assert.ok(listBranch.properties.limit.description.includes('12') && listBranch.properties.limit.description.includes('30'));
  assert.deepEqual(listBranch.properties.projection.enum, ['compact', 'full']);
  assert.equal(listBranch.properties.projection.default, 'compact');
  assert.equal(listBranch.properties.threadId.type, 'string');
  assert.equal(listBranch.properties.threadId.minLength, 1);
  assert.equal(listBranch.properties.threadId.maxLength, 128);
  assert.deepEqual(detailBranch.properties.projection.enum, ['compact', 'full']);
  assert.equal(detailBranch.properties.projection.default, 'compact');

  for (const validSample of [
    { view: 'list' },
    { view: 'list', projection: 'compact', limit: 12 },
    { view: 'list', projection: 'full', limit: 30 },
    { view: 'list', threadId: 'thr-1' },
    { view: 'detail', runId: 'r1' },
    { view: 'detail', runId: 'r1', projection: 'full' },
    { view: 'status', runId: 'run-1' },
    { view: 'artifact', runId: 'run-1', kind: 'report', offset: 0, limit: 4096 },
    { view: 'artifact', postId: 3, kind: 'report' },
    { view: 'request', requestId: 'req-1' },
    { view: 'projects' },
    { view: 'projects', includeWorkers: true },
    { view: 'projects', includeActivity: true },
    { view: 'projects', includeActivity: false },
    { view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: true, includeWorkers: true },
    { view: 'reconcile', runId: 'run-1' },
    { view: 'case_status', caseId: 'case-1' },
    { view: 'case_detail', caseId: 'case-1', afterPostId: 2, limit: 20, projection: 'full' },
    { view: 'case_list', state: 'waiting', template: 'review_loop' },
  ]) {
    assert.equal(queryBranches.filter((b) => matchesObjectSchema(b, validSample)).length, 1, JSON.stringify(validSample));
  }

  for (const invalidSample of [
    { view: 'list', projection: 'bad' },
    { view: 'detail', runId: 'r1', projection: 'bad' },
    { view: 'status', runId: 'r1', projection: 'compact' },
    { view: 'artifact', runId: 'r1', kind: 'report', projection: 'compact' },
    { view: 'request', requestId: 'req-1', projection: 'compact' },
    { view: 'projects', projection: 'compact' },
    { view: 'projects', includeActivity: 'true' },
    { view: 'reconcile', runId: 'r1', projection: 'compact' },
    { view: 'case_list', threadId: 'thr-1' },
  ]) {
    assert.equal(queryBranches.filter((b) => matchesObjectSchema(b, invalidSample)).length, 0, JSON.stringify(invalidSample));
  }

  // overseer_case（5 动作分支）
  const caseTool = TOOL_DEFS.find((t) => t.name === 'overseer_case');
  assert.equal(caseTool.inputSchema.oneOf.length, 5);
  const caseStartBranch = caseTool.inputSchema.oneOf.find((b) => b.properties.action?.const === 'start');
  const caseResumeBranch = caseTool.inputSchema.oneOf.find((b) => b.properties.action?.const === 'resume');
  assert.equal(typeof caseStartBranch.properties.members.items.properties.profile.pattern, 'string');
  assert.equal(caseStartBranch.properties.peerMode.default, undefined);
  assert.deepEqual(caseStartBranch.properties.salonEnd.enum, ['unanimous', 'explicit']);
  assert.equal(caseStartBranch.properties.maxRounds.minimum, 1);
  assert.equal(caseStartBranch.properties.maxRounds.maximum, 32);
  assert.equal(caseResumeBranch.properties.next.default, undefined, 'case.resume.next 不得保留 default continue');
  assert.ok(caseStartBranch.properties.peerMode.description.includes('inline'));
  assert.ok(caseStartBranch.properties.peerMode.description.includes('single'));

  // overseer_submit_wait 与 overseer_case 同步暴露 salonEnd / maxRounds 与省略 default 的 next
  const submitWait = TOOL_DEFS.find((t) => t.name === 'overseer_submit_wait');
  const swStart = submitWait.inputSchema.oneOf.find((b) => b.properties.action?.const === 'start');
  const swResume = submitWait.inputSchema.oneOf.find((b) => b.properties.action?.const === 'resume');
  assert.deepEqual(swStart.properties.salonEnd.enum, ['unanimous', 'explicit']);
  assert.equal(swStart.properties.maxRounds.minimum, 1);
  assert.equal(swStart.properties.maxRounds.maximum, 32);
  assert.equal(swResume.properties.next.default, undefined);
  for (const sample of [
    {
      action: 'start',
      requestId: 'req-c-1',
      template: 'salon',
      projectId: 'dev',
      brief: '讨论架构',
      members: [
        { id: 'a', alias: 'Jamie', profile: 'agy-expert' },
        { id: 'b', alias: 'Codie', profile: 'gpt-expert' },
      ],
    },
    { action: 'pause', requestId: 'req-c-pause', caseId: 'case-1', expectedRevision: 1, reason: '人工复核' },
    { action: 'resume', requestId: 'req-c-2', caseId: 'case-1', expectedRevision: 2, message: '继续', next: 'continue' },
    { action: 'close', requestId: 'req-c-4', caseId: 'case-1', expectedRevision: 4, summary: '已采纳草案' },
    { action: 'release', requestId: 'req-c-5', caseId: 'case-1', expectedRevision: 5, runId: 'run-unknown-1', confirmedStopped: true },
  ]) {
    assert.equal(caseTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, sample)).length, 1, JSON.stringify(sample));
    const once = parseInput('case', sample);
    const twice = parseInput('case', once);
    assert.deepEqual(twice, once, JSON.stringify(sample));
  }

  // overseer_stop（2 分支必填 requestId）
  const stopTool = TOOL_DEFS.find((t) => t.name === 'overseer_stop');
  assert.ok(stopTool.description.includes('caseId') || stopTool.description.includes('委托'));
  assert.ok(stopTool.title.includes('委托'));
  assert.equal(stopTool.inputSchema.oneOf.length, 2);
  assert.equal(stopTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { requestId: 'r1', runId: 'run-1' })).length, 1);
  assert.equal(stopTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { requestId: 'r2', caseId: 'case-1', expectedRevision: 2 })).length, 1);
  assert.equal(stopTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { runId: 'run-1' })).length, 0);
  assert.equal(stopTool.inputSchema.oneOf.filter((b) => matchesObjectSchema(b, { caseId: 'case-1' })).length, 0);

  // board_list / board_detail
  const boardListTool = TOOL_DEFS.find((t) => t.name === 'overseer_board_list');
  assert.equal(boardListTool.inputSchema.properties.projection, undefined);
  assert.equal(boardListTool.inputSchema.properties.limit.default, 30);
  assert.equal(boardListTool.inputSchema.properties.threadId.type, 'string');
  assert.equal(boardListTool.inputSchema.properties.threadId.minLength, 1);
  assert.equal(boardListTool.inputSchema.properties.threadId.maxLength, 128);
  assert.ok(boardListTool.inputSchema.properties.casesCursor);

  const boardDetailTool = TOOL_DEFS.find((t) => t.name === 'overseer_board_detail');
  assert.equal(boardDetailTool.inputSchema.oneOf.length, 2);
  const bdRunBranch = boardDetailTool.inputSchema.oneOf.find((b) => b.required.includes('runId'));
  const bdCaseBranch = boardDetailTool.inputSchema.oneOf.find((b) => b.required.includes('caseId'));
  assert.equal(bdRunBranch.properties.projection, undefined);
  assert.equal(bdRunBranch.properties.limit.default, 24576);
  assert.equal(bdCaseBranch.properties.projection, undefined);
});

test('枚举、冻结状态集、长度上限与协议版本单一真相源一致', () => {
  assert.deepEqual([...PROJECTIONS], ['compact', 'full']);
  assert.deepEqual(CASE_STATES, ['running', 'waiting', 'closed']);
  assert.deepEqual(CASE_TEMPLATES, ['single', 'consult', 'review_loop', 'salon']);
  assert.deepEqual(POST_KINDS, ['control', 'delivery', 'solicit', 'reply', 'ask', 'handover', 'broadcast']);
  assert.deepEqual(MEMORY_SCOPES, ['run', 'case', 'project', 'worker']);
  assert.deepEqual(DRIVER_STOP_MODES, ['process', 'protocol', 'external']);
  for (const list of [CASE_STATES, CASE_TEMPLATES, POST_KINDS, MEMORY_SCOPES, DRIVER_STOP_MODES]) {
    assert.equal(Object.isFrozen(list), true);
  }

  assert.equal(PURPOSES, CASE_PURPOSES);
  assert.equal(ADAPTERS, REGISTERED_DRIVERS);
  assert.equal(CONTRACT_TERMINAL_RUN_STATUSES, TERMINAL_RUN_STATUSES);
  assert.deepEqual(RUN_STATUSES, [...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]);
  for (const scope of MEMORY_SCOPES) {
    assert.equal(isValidMemoryScope(scope), true);
  }
  assert.equal(isValidMemoryScope('invalid_scope'), false);
  assert.equal(MAX_CASE_BRIEF_LEN, 32_768);
  assert.equal(MAX_CASE_MESSAGE_LEN, 16_384);
  assert.equal(MAX_CASE_NOTE_LEN, 2_048);
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  for (const s of ACTIVE_RUN_STATUSES) {
    assert.equal(isActiveRunStatus(s), true);
    assert.equal(isTerminalRunStatus(s), false);
  }
  for (const s of TERMINAL_RUN_STATUSES) {
    assert.equal(isActiveRunStatus(s), false);
    assert.equal(isTerminalRunStatus(s), true);
  }
});
