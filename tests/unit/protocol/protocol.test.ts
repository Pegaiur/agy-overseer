// tests/unit/protocol/protocol.test.ts — @ovsr/protocol 跨平台零 Node I/O 纯单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  PLUGIN_IDENTITY,
  QUERY_ALL_KEYS,
  isContractError,
  isPluginProfile,
  resolvePluginIdentity,
} from '@ovsr/protocol';
import {
  BOARD_EXIT_CLASS_META,
  SUGGESTED_ACTION_LABELS,
  isEphemeralRun,
  isTerminalRunStatus,
  normalizeBoardSuggestedActions,
} from '@ovsr/protocol/ui';
import {
  CANONICAL_TOOL_DEFINITIONS,
  CANONICAL_TOOL_NAMES,
  HOST_ONLY_TOOL_NAMES,
  buildCanonicalToolDefinitions,
  isCanonicalToolName,
} from '@ovsr/protocol/tools';

test('PLUGIN_IDENTITY 严格区隔 next 与 release 双 profile', () => {
  assert.equal(OVERSEER_VERSION, '6.0.0');
  assert.equal(IPC_MAJOR, 4);

  const nextId = resolvePluginIdentity('next');
  const releaseId = resolvePluginIdentity('release');

  assert.equal(nextId.pluginName, 'agy-overseer-next');
  assert.equal(nextId.displayName, 'AGY Overseer (Next)');
  assert.equal(nextId.mcpServerName, 'overseer-next');
  assert.equal(nextId.boardResourceUri, 'ui://agy-overseer-next/board.html');
  assert.equal(nextId.worktreeDirName, 'agy-overseer-next-worktrees');

  assert.equal(releaseId.pluginName, 'agy-overseer');
  assert.equal(releaseId.displayName, 'AGY Overseer');
  assert.equal(releaseId.mcpServerName, 'overseer');
  assert.equal(releaseId.boardResourceUri, 'ui://agy-overseer/board.html');
  assert.equal(releaseId.worktreeDirName, 'agy-overseer-worktrees');

  assert.equal(PLUGIN_IDENTITY.next, nextId);
  assert.equal(isPluginProfile('next'), true);
  assert.equal(isPluginProfile('release'), true);
  assert.equal(isPluginProfile('staging'), false);
});

test('ContractError 携带稳定错误码、retryable 与 details', () => {
  const rootCause = new Error('boom');
  const err = new ContractError(ERROR_CODES.INSTANCE_MISMATCH, '实例不匹配', {
    cause: rootCause,
    retryable: false,
    details: { expected: 'a', actual: 'b' },
  });

  assert.equal(isContractError(err), true);
  assert.equal(isContractError(rootCause), false);
  assert.equal(err.code, 'INSTANCE_MISMATCH');
  assert.equal(err.retryable, false);
  assert.deepEqual(err.details, { expected: 'a', actual: 'b' });
  assert.equal(err.cause, rootCause);
});

test('isEphemeralRun 优先尊重显式三态并安全处理缺省输入', () => {
  assert.equal(isEphemeralRun(null), false);
  assert.equal(isEphemeralRun(undefined), false);
  assert.equal(isEphemeralRun({}), false);
  assert.equal(isEphemeralRun({ ephemeral: true }), true);
  assert.equal(isEphemeralRun({ ephemeral: false }), false);
  assert.equal(isEphemeralRun({ ephemeral: false, ephemeralTriState: 'ephemeral' }), true);
  assert.equal(isEphemeralRun({ ephemeral: true, ephemeralTriState: 'persistent' }), false);
  assert.equal(isEphemeralRun({ ephemeral: true, ephemeralTriState: 'unspecified' }), true);
});

test('规范工具清单精确包含 10 个工具、精确 _meta 与 5 个主持禁止泄露工具', () => {
  assert.equal(CANONICAL_TOOL_NAMES.length, 10);
  assert.equal(new Set(CANONICAL_TOOL_NAMES).size, 10);
  assert.deepEqual([...CANONICAL_TOOL_NAMES], [
    'overseer_dispatch',
    'overseer_case',
    'overseer_query',
    'overseer_stop',
    'overseer_wait',
    'overseer_open_board',
    'overseer_submit_wait',
    'overseer_board_list',
    'overseer_board_detail',
    'overseer_open_scene',
  ]);
  assert.equal(CANONICAL_TOOL_DEFINITIONS.length, 10);
  assert.deepEqual(
    CANONICAL_TOOL_DEFINITIONS.map((def) => def.name),
    [...CANONICAL_TOOL_NAMES],
  );

  // HOST_ONLY_TOOL_NAMES 精确 5 项（含历史禁用令牌 overseer_salon）
  assert.deepEqual([...HOST_ONLY_TOOL_NAMES], [
    'overseer_dispatch',
    'overseer_case',
    'overseer_wait',
    'overseer_submit_wait',
    'overseer_salon',
  ]);
  assert.equal(isCanonicalToolName('overseer_dispatch'), true);
  assert.equal(isCanonicalToolName('overseer_open_board'), true);
  assert.equal(isCanonicalToolName('overseer_salon'), false);
  assert.equal(isCanonicalToolName('overseer_unknown'), false);

  // 按 profile 精确填充 _meta.ui.visibility、resourceUri 与 Antigravity entrypoints
  const releaseDefs = buildCanonicalToolDefinitions('release');
  const byName = new Map(releaseDefs.map((d) => [d.name, d]));
  const openBoard = byName.get('overseer_open_board')!;
  assert.equal(openBoard._meta?.ui?.resourceUri, 'ui://agy-overseer/board.html');
  assert.deepEqual(openBoard._meta?.ui?.visibility, ['model', 'app']);
  assert.deepEqual(openBoard._meta?.['com.google.antigravity/ui']?.entrypoints, [
    { type: 'global', title: 'Overseer' },
    { type: 'aux_pane', title: 'Overseer', hideFloatingComposer: true },
  ]);
  assert.deepEqual(byName.get('overseer_stop')?._meta?.ui?.visibility, ['model', 'app']);
  assert.deepEqual(byName.get('overseer_submit_wait')?._meta?.ui?.visibility, ['model']);
  assert.deepEqual(byName.get('overseer_board_list')?._meta?.ui?.visibility, ['app']);
  assert.deepEqual(byName.get('overseer_board_detail')?._meta?.ui?.visibility, ['app']);
  assert.deepEqual(byName.get('overseer_open_scene')?._meta?.ui?.visibility, ['app']);

  // @ovsr/protocol/ui 4 类出点元信息、7 项中文建议动作与 isTerminalRunStatus
  assert.equal(BOARD_EXIT_CLASS_META.converged.badge, '已收敛');
  assert.equal(BOARD_EXIT_CLASS_META.needs_ruling.badge, '待裁决');
  assert.equal(BOARD_EXIT_CLASS_META.fault.badge, '异常阻断');
  assert.equal(BOARD_EXIT_CLASS_META.interrupted.badge, '已中断');
  assert.equal(Object.keys(SUGGESTED_ACTION_LABELS).length, 7);
  assert.equal(SUGGESTED_ACTION_LABELS['step:retry'], '重试当前写阶段');
  assert.equal(SUGGESTED_ACTION_LABELS['step:rework'], '原树返工（rework）');
  assert.equal(isTerminalRunStatus('completed'), true);
  assert.equal(isTerminalRunStatus('unknown'), true);
  assert.equal(isTerminalRunStatus('running'), false);

  // V6 W3A + P1b：QUERY_TOOL_SCHEMA 与 QUERY_ALL_KEYS/11 视图同步；submit_wait 精确 4 路动作分支且选择器接受集合与原 7 路等价
  const queryDef = byName.get('overseer_query')!;
  const queryProps = queryDef.inputSchema.properties ?? {};
  assert.deepEqual(Object.keys(queryProps).sort(), [...QUERY_ALL_KEYS].sort());
  assert.deepEqual(queryProps['view']?.['enum'], [
    'projects', 'workers', 'list', 'detail', 'status', 'artifact',
    'request', 'reconcile', 'case_list', 'case_detail', 'case_status',
  ]);
  assert.equal(queryProps['limit']?.['minimum'], 1);
  assert.equal(queryProps['limit']?.['maximum'], 65536);

  // 全部 10 工具 Schema 严禁出现 $defs / $ref
  for (const def of releaseDefs) {
    const serialized = JSON.stringify(def.inputSchema);
    assert.equal(serialized.includes('"$defs"'), false, `${def.name} 严禁使用 $defs`);
    assert.equal(serialized.includes('"$ref"'), false, `${def.name} 严禁使用 $ref`);
  }

  const submitWaitDef = byName.get('overseer_submit_wait')!;
  const submitWaitBranches = (submitWaitDef.inputSchema.oneOf ?? []) as readonly Record<string, unknown>[];
  assert.equal(submitWaitBranches.length, 4);
  const findSwBranch = (
    predicate: (branch: Record<string, unknown>, props: Record<string, Record<string, unknown>>, req: readonly string[]) => boolean,
  ): Record<string, unknown> => {
    const found = submitWaitBranches.find((b) =>
      predicate(
        b,
        (b['properties'] ?? {}) as Record<string, Record<string, unknown>>,
        (b['required'] ?? []) as readonly string[],
      ),
    );
    assert.ok(found, '缺少预期 overseer_submit_wait 分支');
    return found;
  };
  const dispatchCreateBranch = findSwBranch((_b, props, req) => !props['action'] && !req.includes('workerId'));
  const dispatchContinueBranch = findSwBranch((_b, props, req) => !props['action'] && req.includes('workerId'));
  const caseOpenBranch = findSwBranch((_b, props) => props['action']?.['const'] === 'open');
  const caseStepBranch = findSwBranch((_b, props) => props['action']?.['const'] === 'step');

  const propsOf = (b: Record<string, unknown>) =>
    (b['properties'] ?? {}) as Record<string, Record<string, unknown>>;
  assert.deepEqual(propsOf(caseOpenBranch)['policy']?.['enum'], ['round_robin', 'verify_loop']);
  assert.deepEqual(propsOf(caseOpenBranch)['peerMode']?.['enum'], ['inline', 'end_turn']);
  assert.deepEqual(propsOf(caseOpenBranch)['end']?.['enum'], ['unanimous', 'explicit']);
  assert.equal(propsOf(caseOpenBranch)['maxRounds']?.['minimum'], 1);
  assert.equal(propsOf(caseOpenBranch)['maxRounds']?.['maximum'], 32);
  assert.deepEqual(propsOf(dispatchCreateBranch)['mode']?.['type'], ['string', 'null']);
  assert.equal(typeof propsOf(dispatchCreateBranch)['mode']?.['description'], 'string');
  assert.deepEqual(propsOf(dispatchContinueBranch)['mode']?.['type'], ['string', 'null']);
  assert.deepEqual(
    ((propsOf(caseOpenBranch)['members']?.['items'] as Record<string, unknown> | undefined)?.['properties'] as Record<string, Record<string, unknown>> | undefined)?.['mode']?.['type'],
    ['string', 'null'],
  );
  assert.equal(propsOf(caseOpenBranch)['mode'], undefined, 'V6 case(open) 禁止顶层 mode');
  assert.equal(propsOf(caseStepBranch)['mode'], undefined, 'submit_wait step 分支维持封闭键集禁止 mode');

  // 最小 JSON Schema 分支匹配器：校验 4 路 dispatch_create 三选择器 8 种组合与原 7 路完全等价，且 dispatch_continue 拒收路径/profile/purpose
  const matchesBranch = (schema: Record<string, unknown>, payload: Record<string, unknown>): boolean => {
    const req = (schema['required'] ?? []) as readonly string[];
    for (const r of req) {
      if (!(r in payload)) return false;
    }
    const props = propsOf(schema);
    if (schema['additionalProperties'] === false) {
      for (const k of Object.keys(payload)) {
        if (!(k in props)) return false;
      }
    }
    for (const [k, v] of Object.entries(payload)) {
      const p = props[k];
      if (!p) continue;
      if (p['type'] === 'string') {
        if (typeof v !== 'string') return false;
        if (typeof p['minLength'] === 'number' && v.length < p['minLength']) return false;
      }
    }
    const notNode = schema['not'] as Record<string, unknown> | undefined;
    if (notNode && Array.isArray(notNode['anyOf'])) {
      const hitExcluded = (notNode['anyOf'] as readonly Record<string, unknown>[]).some((sub) => {
        const subReq = (sub['required'] ?? []) as readonly string[];
        return subReq.every((r) => r in payload);
      });
      if (hitExcluded) return false;
    }
    return true;
  };

  const selectorMatrix: readonly { readonly payload: Record<string, unknown>; readonly expected: boolean }[] = [
    { payload: { brief: 'ok' }, expected: true },
    { payload: { brief: 'ok', projectPath: '/repo' }, expected: true },
    { payload: { brief: 'ok', cwd: '/repo/sub' }, expected: true },
    { payload: { brief: 'ok', projectId: 'proj-1' }, expected: true },
    { payload: { brief: 'ok', projectPath: '/repo', cwd: '/repo/sub' }, expected: false },
    { payload: { brief: 'ok', projectPath: '/repo', projectId: 'proj-1' }, expected: false },
    { payload: { brief: 'ok', cwd: '/repo/sub', projectId: 'proj-1' }, expected: false },
    { payload: { brief: 'ok', projectPath: '/repo', cwd: '/repo/sub', projectId: 'proj-1' }, expected: false },
    { payload: { brief: 'ok', projectPath: '' }, expected: false },
    { payload: { brief: 'ok', cwd: '' }, expected: false },
    { payload: { brief: 'ok', projectId: '' }, expected: false },
  ];
  for (const { payload, expected } of selectorMatrix) {
    assert.equal(
      matchesBranch(dispatchCreateBranch, payload),
      expected,
      `dispatch_create 选择器接受集合漂移：${JSON.stringify(payload)}`,
    );
  }
  assert.equal(matchesBranch(dispatchContinueBranch, { workerId: 'wrk-1', brief: 'hi' }), true);
  for (const forbidden of ['projectPath', 'cwd', 'projectId', 'profile', 'purpose'] as const) {
    assert.equal(
      matchesBranch(dispatchContinueBranch, { workerId: 'wrk-1', brief: 'hi', [forbidden]: 'x' }),
      false,
      `dispatch_continue 必须拒收 ${forbidden}`,
    );
  }
});

test('normalizeBoardSuggestedActions 归一化旧 retry/resume* -> step*、过滤 query_detail、保序去重 <= 3 与 unresolvedRunIds 置首 release', () => {
  // 旧 single fault 出口：['query_detail', 'retry', 'close'] -> ['step', 'close']
  const singleFault = normalizeBoardSuggestedActions(['query_detail', 'retry', 'close']);
  assert.deepEqual([...singleFault], ['step', 'close']);
  assert.equal(Object.isFrozen(singleFault), true);

  // 带未释放占位：确保 release 位于队首且保留合法后续动作（<= 3）
  const singleUnknown = normalizeBoardSuggestedActions(
    ['query_detail', 'release', 'close'],
    ['run-unk-1'],
  );
  assert.deepEqual([...singleUnknown], ['release', 'close']);
  assert.equal(Object.isFrozen(singleUnknown), true);

  const prependedRelease = normalizeBoardSuggestedActions(
    ['resume:rework', 'step:review', 'close'],
    ['run-unk-1'],
  );
  assert.deepEqual([...prependedRelease], ['release', 'step:rework', 'step:review']);

  const reorderedRelease = normalizeBoardSuggestedActions(['close', 'release'], ['run-unk-1']);
  assert.deepEqual([...reorderedRelease], ['release', 'close']);

  // retry 与 resume/step 同时出现时保序去重，并过滤未知/MCP 专用动作与原型属性键
  const deduped = normalizeBoardSuggestedActions([
    'query_detail',
    'wait',
    'retry',
    'resume',
    'step',
    'toString',
    '__proto__',
    'resume:publish',
    'close',
  ]);
  assert.deepEqual([...deduped], ['step', 'step:publish', 'close']);

  // 空输入与空白 unresolvedRunIds 安全处理
  assert.deepEqual([...normalizeBoardSuggestedActions(undefined)], []);
  assert.deepEqual([...normalizeBoardSuggestedActions([], ['', '   '])], []);
  assert.deepEqual([...normalizeBoardSuggestedActions(undefined, ['run-unk-2'])], ['release']);

  // SUGGESTED_ACTION_LABELS 规范文案
  assert.equal(SUGGESTED_ACTION_LABELS.step, '继续推进（step）');
  assert.equal(SUGGESTED_ACTION_LABELS.release, '释放占用（release）');
  assert.equal(SUGGESTED_ACTION_LABELS.close, '结案（close）');
});
