// tests/unit/shared/peer-contract.test.mjs — 表驱动 ovsr-action 解析、异常保原文、名册权限/盲审阻断、深度上限与超长围栏扫描测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PEER_MAX_DEPTH,
  canAsk,
  canHandover,
  checkPeerActionDepth,
  classifyReviewVerdict,
  computeActionBudgetCost,
  createOvsrActionScanner,
  getPeerCallDepth,
  isPeerDepthAllowed,
  parseOvsrAction,
  validateStageAction,
} from '../../../src/shared/peer.mjs';

test('parseOvsrAction：无尾块完成、requireBlock 缺块报错、合法四动作预算计算与嵌套示例不误判', () => {
  assert.equal(PEER_MAX_DEPTH, 1);

  const plain = parseOvsrAction('已完成分析并修改测试，全部通过。');
  assert.equal(plain.ok, true);
  assert.equal(plain.hasAction, false);
  assert.equal(plain.action.action, 'complete');
  assert.equal(plain.action.implicit, true);
  assert.equal(plain.bodyText, '已完成分析并修改测试，全部通过。');

  const missingReq = parseOvsrAction('正文报告内容', { requireBlock: true });
  assert.equal(missingReq.ok, false);
  assert.equal(missingReq.code, 'missing_action');
  assert.equal(missingReq.executed, false);
  assert.equal(missingReq.rawReport, '正文报告内容');

  const validMatrix = [
    {
      name: 'ask_peer 双目标',
      text: `发现接口边界不明确。\n\n\`\`\`ovsr-action\n${JSON.stringify({ action: 'ask_peer', to: ['rev1', 'rev2'], question: '请确认错误码契约', refs: ['src/shared/case.mjs'] })}\n\`\`\``,
      cost: { dispatchCost: 2, returnHold: 1, total: 3 },
      check: (res) => assert.deepEqual(res.action.to, ['rev1', 'rev2']),
    },
    {
      name: 'handover',
      text: '交接说明\n```ovsr-action\n{"action":"handover","to":"author","nextStep":"执行返工"}\n```',
      cost: { dispatchCost: 1, returnHold: 0, total: 1 },
    },
    {
      name: 'ask_human',
      text: '需要确认\n```ovsr-action\n{"action":"ask_human","question":"选方案 A 还是 B?","options":["A","B"]}\n```',
      cost: { dispatchCost: 0, returnHold: 0, total: 0 },
      check: (res) => assert.deepEqual(res.action.options, ['A', 'B']),
    },
    {
      name: 'complete',
      text: '收尾\n```ovsr-action\n{"action":"complete","message":"全部完成"}\n```',
      cost: { dispatchCost: 0, returnHold: 0, total: 0 },
      check: (res) => assert.equal(res.action.message, '全部完成'),
    },
    {
      name: '嵌套代码示例不误判',
      text: ['说明文档包含示例：', '````markdown', '```ovsr-action', '{"action":"ask_peer","to":"ghost","question":"示例"}', '```', '````', '', '```ovsr-action', '{"action":"complete","message":"真实收尾"}', '```'].join('\n'),
      check: (res) => assert.equal(res.action.action, 'complete'),
    },
  ];
  for (const row of validMatrix) {
    const res = parseOvsrAction(row.text);
    assert.equal(res.ok, true, row.name);
    assert.equal(res.hasAction, true, row.name);
    assert.equal(res.executed, true, row.name);
    if (row.cost) assert.deepEqual(computeActionBudgetCost(res.action), row.cost, row.name);
    row.check?.(res);
  }
});

test('parseOvsrAction：异常尾块格式错误矩阵一律未执行且保留原文报告', () => {
  const badCases = [
    ['未闭合', '报告原文 A\n```ovsr-action\n{"action":"complete"}', 'unclosed_action'],
    ['非末尾', '报告原文 B\n```ovsr-action\n{"action":"complete"}\n```\n尾部多出文字', 'non_trailing_action'],
    ['重复块', '报告原文 C\n```ovsr-action\n{"action":"complete"}\n```\n```ovsr-action\n{"action":"complete"}\n```', 'duplicate_action'],
    ['非法 JSON', '报告原文 D\n```ovsr-action\n{not-json}\n```', 'invalid_json'],
    ['空块', '报告原文 E\n```ovsr-action\n   \n```', 'invalid_json'],
    ['未授权字段', '报告原文 F\n```ovsr-action\n{"action":"complete","shell":"rm -rf /"}\n```', 'invalid_action_schema'],
  ];
  for (const [label, text, expectedCode] of badCases) {
    const res = parseOvsrAction(text);
    assert.equal(res.ok, false, `${label} 应拒收`);
    assert.equal(res.executed, false, `${label} 不得标记已执行`);
    assert.equal(res.code, expectedCode, `${label} 错误码不符`);
    assert.equal(res.rawReport, text, `${label} 必须保留原文报告`);
  }
});

test('名册权限、深度上限 1 与盲审激活全角色组合阻断矩阵', () => {
  const members = [
    { id: 'author', role: 'author', canAsk: ['helper', 'rev1'], canHandover: ['helper'] },
    { id: 'helper', role: 'advisor', canAsk: ['rev1', 'author'], canHandover: ['rev1'] },
    { id: 'rev1', role: 'reviewer', canAsk: ['helper', 'author'], canHandover: ['author'] },
    { id: 'p1', role: 'peer', canAsk: ['p2'], canHandover: ['p2'] },
    { id: 'p2', role: 'peer', canAsk: ['p1'], canHandover: [] },
  ];

  // 非盲审态授权校验
  assert.equal(canAsk(members, 'author', ['helper']).allowed, true);
  assert.equal(canAsk(members, 'author', ['author']).denied[0].code, 'self_call');
  assert.equal(canAsk([{ id: 'helper', role: 'advisor', canAsk: ['author'] }, { id: 'rev1', role: 'reviewer' }], 'helper', ['rev1']).denied[0].code, 'peer_not_authorized');
  assert.equal(canHandover(members, 'author', 'helper').allowed, true);
  assert.equal(canHandover([{ id: 'helper', role: 'advisor', canHandover: [] }, { id: 'author', role: 'author' }], 'helper', 'author').allowed, false);

  // 盲审激活阻断全部角色组合的 ask_peer 与 handover
  for (const [from, targets] of [['author', ['rev1']], ['author', ['helper']], ['helper', ['rev1']], ['p1', ['p2']]]) {
    const res = canAsk(members, from, targets, { independentReviewActive: true });
    assert.equal(res.allowed, false, `blind ask ${from}->${targets}`);
    assert.equal(res.denied[0].code, 'blind_review_blocked');
  }
  for (const [from, to] of [['author', 'helper'], ['p1', 'p2']]) {
    assert.equal(canHandover(members, from, to, { independentReviewActive: true }).code, 'blind_review_blocked');
  }

  // 深度上限 1
  assert.equal(getPeerCallDepth({ kind: 'control', payload: {} }), 0);
  assert.equal(getPeerCallDepth({ kind: 'ask', payload: {} }), 1);
  assert.equal(isPeerDepthAllowed(0), true);
  assert.equal(isPeerDepthAllowed(1), false);
  assert.equal(checkPeerActionDepth('ask_peer', 0).allowed, true);
  assert.equal(checkPeerActionDepth('ask_peer', 1).allowed, false);
  assert.equal(checkPeerActionDepth('ask_peer', 1).code, 'peer_depth_exceeded');
  assert.equal(checkPeerActionDepth('handover', 1).allowed, false);
  assert.equal(checkPeerActionDepth('ask_human', 1).allowed, true);
  assert.equal(checkPeerActionDepth('complete', 1).allowed, true);
});

test('createOvsrActionScanner 超长围栏扫描与 classifyReviewVerdict 结论判定矩阵', () => {
  const scanMatrix = [
    {
      name: '540KiB 重叠区末尾唯一合法 complete 块',
      chunks: [`${'a'.repeat(540 * 1024)}\n\n`, '```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: false, parsedAction: 'complete' },
    },
    {
      name: '头尾双 ovsr-action（>600KiB 不重叠）',
      chunks: ['```ovsr-action\n{"action":"complete"}\n```\n', 'x'.repeat(600 * 1024), '\n```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 2, unclosed: false, trailingNonEmpty: false },
    },
    {
      name: '520KiB 后中段藏块 + 尾部合法块',
      chunks: [`${'h'.repeat(520 * 1024)}\n`, '```ovsr-action\n{"action":"complete"}\n```\n', `${'m'.repeat(100 * 1024)}\n`, '```ovsr-action\n{"action":"complete"}\n```\n'],
      expect: { blockCount: 2, unclosed: false, trailingNonEmpty: false },
    },
    {
      name: '超长报告末尾未闭合围栏',
      chunks: [`${'中'.repeat(180_000)}\n\n`, '```ovsr-action\n{"action":"ask_human","question":"未闭合'],
      expect: { blockCount: 1, unclosed: true, trailingNonEmpty: false },
    },
    {
      name: '控制块后存在尾随非空正文',
      chunks: ['```ovsr-action\n{"action":"complete"}\n```\n', '多出的正文\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: true },
    },
    {
      name: '单个 ovsr-action 块超 8KiB',
      chunks: [`${'z'.repeat(128)}\n`, '```ovsr-action\n', `{"action":"ask_human","question":"${'x'.repeat(9 * 1024)}"}\n`, '```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: true },
    },
    {
      name: '嵌套示例块不误判（仅识别顶层真实尾块）',
      chunks: ['````markdown\n```ovsr-action\n{"action":"ask_peer","to":"ghost","question":"ex"}\n```\n````\n', '\n```ovsr-action\n{"action":"ask_human","question":"真实确认"}\n```\n'],
      expect: { blockCount: 1, unclosed: false, trailingNonEmpty: false, tooLarge: false, parsedAction: 'ask_human' },
    },
    {
      name: '纯超长正文无控制块',
      chunks: ['p'.repeat(540 * 1024)],
      expect: { blockCount: 0, unclosed: false, trailingNonEmpty: false },
    },
  ];
  for (const row of scanMatrix) {
    const scanner = createOvsrActionScanner();
    for (const ch of row.chunks) scanner.feed(ch);
    const out = scanner.finish();
    assert.equal(out.blockCount, row.expect.blockCount, `${row.name}: blockCount`);
    assert.equal(out.unclosed, row.expect.unclosed, `${row.name}: unclosed`);
    assert.equal(out.trailingNonEmpty, row.expect.trailingNonEmpty, `${row.name}: trailingNonEmpty`);
    if (row.expect.tooLarge !== undefined) {
      assert.equal(out.lastBlock?.tooLarge, row.expect.tooLarge, `${row.name}: tooLarge`);
    }
    if (row.expect.parsedAction) {
      const parsed = parseOvsrAction(`\`\`\`ovsr-action\n${out.lastBlock.text}\n\`\`\``, { requireBlock: true });
      assert.equal(parsed.ok, true, `${row.name}: parsed.ok`);
      assert.equal(parsed.action.action, row.expect.parsedAction, `${row.name}: parsed.action`);
    }
  }

  const verdictMatrix = [
    [`${'概述说明'.repeat(120)}\n\nVerdict: revise\n请修正边界条件。`, 'changes_requested'],
    ['已验证 Promise.reject() 分支正确，无需修改。', 'approve'],
    ['处理了 Promise.reject 异常路径，看起来 LGTM。', 'approve'],
    ['Verdict: reject', 'changes_requested'],
    ['结论：rejected，存在边界错误', 'changes_requested'],
    ['整体设计清晰，无需修改。', 'approve'],
    ['结论：需要修改并发边界', 'changes_requested'],
  ];
  for (const [text, expected] of verdictMatrix) {
    assert.equal(classifyReviewVerdict(text), expected, text.slice(0, 40));
  }
});

test('complete.outcome 白名单校验与 validateStageAction 跨阶段/缺失区分矩阵', () => {
  for (const outcome of ['approve', 'changes_requested', 'unverified', 'changed', 'disputed', 'no_change']) {
    const res = parseOvsrAction(`说明\n\`\`\`ovsr-action\n{"action":"complete","outcome":"${outcome}"}\n\`\`\``);
    assert.equal(res.ok, true, outcome);
    assert.equal(res.action.outcome, outcome);
  }
  const badOutcome = parseOvsrAction('说明\n```ovsr-action\n{"action":"complete","outcome":"lgtm"}\n```');
  assert.equal(badOutcome.ok, false);
  assert.equal(badOutcome.code, 'invalid_action');

  const reviewApprove = parseOvsrAction('通过\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```');
  const reworkChanged = parseOvsrAction('已改\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```');
  const plainImplicit = parseOvsrAction('纯正文无控制块');
  const explicitNoOutcome = parseOvsrAction('说明\n```ovsr-action\n{"action":"complete","message":"done"}\n```');
  const missingReq = parseOvsrAction('正文', { requireBlock: true });
  const badJson = parseOvsrAction('正文\n```ovsr-action\n{bad}\n```');

  // 合法同阶段
  assert.equal(validateStageAction(reviewApprove, 'review').ok, true);
  assert.equal(validateStageAction(reviewApprove, 'review').status, 'complete');
  assert.equal(validateStageAction(reworkChanged, 'rework').ok, true);
  assert.equal(validateStageAction(reworkChanged, 'rework').outcome, 'changed');

  // 跨阶段错写一律判 invalid_action
  assert.equal(validateStageAction(reworkChanged, 'review').code, 'invalid_action');
  assert.equal(validateStageAction(reviewApprove, 'rework').code, 'invalid_action');
  assert.equal(validateStageAction(reviewApprove, 'single').code, 'invalid_action');

  // 缺失信号与畸形错误明确区分
  const revImplicit = validateStageAction(plainImplicit, 'review');
  assert.equal(revImplicit.ok, false);
  assert.equal(revImplicit.status, 'missing');
  assert.equal(revImplicit.implicit, true);
  assert.equal(revImplicit.code, 'missing_outcome');

  const rewMissingOutcome = validateStageAction(explicitNoOutcome, 'rework');
  assert.equal(rewMissingOutcome.ok, false);
  assert.equal(rewMissingOutcome.status, 'missing');
  assert.equal(rewMissingOutcome.implicit, false);
  assert.equal(rewMissingOutcome.hasAction, true);

  const missingBlock = validateStageAction(missingReq, 'rework');
  assert.equal(missingBlock.ok, false);
  assert.equal(missingBlock.status, 'missing');
  assert.equal(missingBlock.code, 'missing_action');

  const badCheck = validateStageAction(badJson, 'rework');
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.status, 'invalid');
  assert.equal(badCheck.code, 'invalid_json');

  // 普通阶段无尾块视为合法隐式完成
  const singleImplicit = validateStageAction(plainImplicit, 'single');
  assert.equal(singleImplicit.ok, true);
  assert.equal(singleImplicit.status, 'implicit_complete');
  assert.equal(singleImplicit.implicit, true);
});
