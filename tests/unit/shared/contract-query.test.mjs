// tests/unit/shared/contract-query.test.mjs — 表驱动 query 各视图、board_*、stop / open_scene 互斥与 parseResult 契约测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ERROR_CODES,
  canonicalJson,
  parseInput,
  parseResult,
} from '../../../src/shared/contract.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('query 视图默认投影、条件默认 limit、切片边界与双次解析幂等', () => {
  const exactCases = [
    [{ view: 'status', runId: 'run-1' }, { view: 'status', runId: 'run-1' }],
    [{ view: 'projects' }, { view: 'projects' }],
    [{ view: 'projects', includeActivity: false }, { view: 'projects' }],
    [{ view: 'projects', includeActivity: true }, { view: 'projects', includeActivity: true }],
    [
      { view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: true, includeWorkers: true },
      { view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: true, includeWorkers: true },
    ],
    [{ view: 'projects', projectPath: 'W:\\dev\\repo', includeActivity: false, includeWorkers: false }, { view: 'projects', projectPath: 'W:\\dev\\repo' }],
    [{ view: 'reconcile', runId: 'run-1' }, { view: 'reconcile', runId: 'run-1' }],
    [{ view: 'request', requestId: 'req-1' }, { view: 'request', requestId: 'req-1' }],
    [{ view: 'list' }, { view: 'list', projection: 'compact', limit: 12 }],
    [{ view: 'list', projection: 'compact' }, { view: 'list', projection: 'compact', limit: 12 }],
    [{ view: 'list', projection: 'full' }, { view: 'list', projection: 'full', limit: 30 }],
    [{ view: 'list', projection: 'compact', limit: 25, projectId: 'dev' }, { view: 'list', projection: 'compact', projectId: 'dev', limit: 25 }],
    [{ view: 'list', threadId: 'thr-abc-12345678' }, { view: 'list', projection: 'compact', threadId: 'thr-abc-12345678', limit: 12 }],
    [{ view: 'list', adapter: 'agy-acp', threadId: 'thr-any-id' }, { view: 'list', adapter: 'agy-acp', projection: 'compact', threadId: 'thr-any-id', limit: 12 }],
    [{ view: 'detail', runId: 'run-1' }, { view: 'detail', runId: 'run-1', projection: 'compact' }],
    [{ view: 'detail', runId: 'run-1', projection: 'full' }, { view: 'detail', runId: 'run-1', projection: 'full' }],
    [{ view: 'artifact', runId: 'run-1', kind: 'report' }, { view: 'artifact', runId: 'run-1', kind: 'report', offset: 0, limit: 4096 }],
    [{ view: 'artifact', postId: 5, kind: 'report' }, { view: 'artifact', postId: 5, kind: 'report', offset: 0, limit: 4096 }],
  ];
  for (const [raw, expected] of exactCases) {
    const parsed = parseInput('query', raw);
    assert.deepEqual(parsed, expected, JSON.stringify(raw));
    assert.deepEqual(parseInput('query', parsed), parsed);
    assert.equal(canonicalJson(parseInput('query', parsed)), canonicalJson(parsed));
  }
  assert.equal('threadId' in parseInput('query', { view: 'list' }), false);
  assert.equal('includeActivity' in parseInput('query', { view: 'projects', includeActivity: false }), false);

  for (const goodLimit of [4, 2048, 24576, 65536]) {
    const parsed = parseInput('query', { view: 'artifact', runId: 'run-1', kind: 'diff', limit: goodLimit });
    assert.equal(parsed.limit, goodLimit);
    assert.deepEqual(parseInput('query', parsed), parsed);
  }
});

test('query 非法参数、投影越界、threadId / includeActivity / projectPath 与退休 salon_* 视图拒收矩阵', () => {
  const invalidQueries = [
    { view: 'status', runId: 'run-1', extra: true },
    { view: 'projects', runId: 'run-1' },
    { view: 'projects', projection: 'compact' },
    { view: 'projects', worktreeForProjectId: 'dev' },
    { view: 'projects', includeActivity: true, worktreeForProjectId: 'dev' },
    { view: 'projects', projectPath: '\\\\server\\share\\repo' },
    { view: 'projects', projectPath: 'relative/path' },
    ...['true', 'false', 1, 0, null, []].map((badBool) => ({ view: 'projects', includeActivity: badBool })),
    { view: 'reconcile' },
    { view: 'reconcile', runId: 'run-1', extra: true },
    { view: 'reconcile', runId: 'run-1', projection: 'compact' },
    { view: 'request', requestId: 'req-1', projection: 'compact' },
    { view: 'status', runId: 'run-1', projection: 'compact' },
    { view: 'list', projection: 'summary' },
    { view: 'list', projection: null },
    { view: 'detail', runId: 'run-1', projection: 'lite' },
    { view: 'artifact', runId: 'run-1', kind: 'report', projection: 'compact' },
    { view: 'artifact', kind: 'report' },
    { view: 'artifact', runId: 'r1', postId: 5, kind: 'report' },
    { view: 'artifact', postId: 0, kind: 'report' },
    { view: 'artifact', runId: 'run-1', kind: 'report', offset: -1 },
    ...[3, 65537, 0, -1, 1.5, '4096'].map((limit) => ({ view: 'artifact', runId: 'run-1', kind: 'report', limit })),
    ...['', '   ', 'thr with space', 'thr\nid', 'a'.repeat(129), 123, null].map((threadId) => ({ view: 'list', threadId })),
    { view: 'case_list', threadId: 'thr-1' },
    { view: 'salon_list' },
    { view: 'salon_detail' },
    { view: 'salon_status' },
    { view: 'unknown_view' },
  ];
  for (const bad of invalidQueries) {
    throwsContractError(() => parseInput('query', bad), ERROR_CODES.INVALID_INPUT, undefined, JSON.stringify(bad));
  }
});

test('board_* 默认值与隔离、stop/open_scene/board_detail 互斥、canonicalJson 与 parseResult', () => {
  assert.deepEqual(parseInput('board_list', {}), { limit: 30 });
  assert.equal('threadId' in parseInput('board_list', {}), false);
  const boardWithThread = parseInput('board_list', { scope: 'all', threadId: 'thr-board-1' });
  assert.deepEqual(boardWithThread, { scope: 'all', threadId: 'thr-board-1', limit: 30 });
  assert.deepEqual(parseInput('board_list', boardWithThread), boardWithThread);
  const boardWithCursor = parseInput('board_list', { scope: 'all', casesCursor: 'case-cur-2' });
  assert.deepEqual(boardWithCursor, { scope: 'all', casesCursor: 'case-cur-2', limit: 30 });
  assert.deepEqual(parseInput('board_list', boardWithCursor), boardWithCursor);

  assert.deepEqual(parseInput('board_detail', { runId: 'run-1', artifactKind: 'report' }), {
    runId: 'run-1',
    artifactKind: 'report',
    offset: 0,
    limit: 24 * 1024,
  });
  assert.deepEqual(parseInput('board_detail', { runId: 'run-1', artifactKind: 'diff', offset: 100, limit: 4096 }), {
    runId: 'run-1',
    artifactKind: 'diff',
    offset: 100,
    limit: 4096,
  });
  assert.deepEqual(parseInput('stop', { requestId: 'req-stop-c1', caseId: 'case-1' }), { requestId: 'req-stop-c1', caseId: 'case-1' });
  assert.deepEqual(parseInput('stop', { requestId: 'req-stop-c2', caseId: 'case-1', expectedRevision: 3 }), { requestId: 'req-stop-c2', caseId: 'case-1', expectedRevision: 3 });

  for (const op of ['stop', 'open_scene', 'board_detail']) {
    const base = op === 'stop' ? { requestId: 'req-mut-1' } : {};
    assert.deepEqual(parseInput(op, { ...base, caseId: 'case-1' }), { ...base, caseId: 'case-1' });
    assert.deepEqual(parseInput(op, { ...base, runId: 'run-1' }), { ...base, runId: 'run-1' });
    for (const bad of [base, { ...base, runId: 'run-1', caseId: 'case-1' }]) {
      throwsContractError(() => parseInput(op, bad), ERROR_CODES.INVALID_INPUT, undefined, `${op} ${JSON.stringify(bad)}`);
    }
  }

  for (const [op, bad] of [
    ['board_list', { projection: 'compact' }],
    ['board_detail', { runId: 'run-1', projection: 'compact' }],
    ['open_board', { projection: 'compact' }],
    ...['', '   ', 'thr with space', 'thr\nid', 'a'.repeat(129), 123, null].map((threadId) => ['board_list', { threadId }]),
    ['stop', { runId: 'run-1' }],
    ['stop', { caseId: 'case-1' }],
    ['stop', { caseId: 'case-1', expectedRevision: 3 }],
    ['stop', { requestId: '', runId: 'run-1' }],
    ['stop', { requestId: 'salon.stop.1', caseId: 'case-1' }],
    ['stop', { requestId: 'req-stop-bad-1', caseId: 'case-1', expectedRevision: 0 }],
    ['stop', { requestId: 'req-stop-bad-2', caseId: 'case-1', expectedRevision: -1 }],
    ['stop', { requestId: 'req-stop-bad-3', caseId: 'case-1', expectedRevision: 1.5 }],
    ['stop', { requestId: 'req-stop-bad-4', caseId: 'case-1', expectedRevision: '3' }],
    ['stop', { requestId: 'req-stop-bad-5', runId: 'run-1', expectedRevision: 1 }],
  ]) {
    throwsContractError(() => parseInput(op, bad), ERROR_CODES.INVALID_INPUT, undefined, `${op} ${JSON.stringify(bad)}`);
  }

  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.deepEqual(parseResult('stop', { ok: true, data: { runId: 'run-1', status: 'stopping' } }), {
    ok: true,
    data: { runId: 'run-1', status: 'stopping' },
  });
  throwsContractError(() => parseResult('stop', { ok: true }), ERROR_CODES.INVALID_INPUT);
});
