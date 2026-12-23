// tests/unit/sidecar/session-reuse.test.mjs — 纯单测：覆盖资格矩阵、名册槽位映射、显式键溯源、锚点/指纹判定与安全清理门禁。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import {
  areSessionFingerprintsEqual,
  buildAgyMemberSessionLockKey,
  buildSessionFingerprint,
  canSafelyCleanupMemberSessionDir,
  classifySessionEligibility,
  cleanupClosedCaseSessionDirs,
  collectSessionChainProvenance,
  evaluateCodexResumeCandidate,
  filterDeltaReplies,
  resolveAgyPersistentSessionKey,
  resolveCodexEffectiveSessionKey,
  resolveCodexReserveTarget,
  resolveExplicitStartMemberSessionKey,
  resolveMemberSessionPlan,
  resolveMemberSlot,
} from '../../../src/sidecar/session-reuse.mjs';
import { prepareCaseContext } from '../../../src/adapters/source-context.mjs';

function makeStubWorktrees(base = 'W:\\tmp\\wt-base') {
  const cleaned = [];
  return {
    cleaned,
    getExpectedMemberSessionDir(caseId, slot) {
      return path.join(base, `gemini-case-${caseId}-${slot}`);
    },
    ensureMemberSessionDir(caseId, slot) {
      return path.join(base, `gemini-case-${caseId}-${slot}`);
    },
    cleanupMemberSessionDir(caseId, slot, storedDir) {
      cleaned.push({ caseId, slot, storedDir });
    },
  };
}

test('1. classifySessionEligibility：完整表驱动覆盖四模板与隔离红线', () => {
  const wt = makeStubWorktrees();
  const baseMember = { id: 'a1', adapter: 'agy-acp', access: 'write' };

  const matrix = [
    {
      name: 'review_loop implement -> seed',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'agy-acp', input: { phase: 'implement', turnContext: { stage: 'implement' } } },
      expect: { eligible: true, allowResume: false, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'review_loop rework -> resume + seed',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'agy-acp', input: { phase: 'rework', turnContext: { stage: 'rework' } } },
      expect: { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'review_loop review（盲审）-> ephemeral',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'review' } },
      run: { adapter: 'agy-acp', input: { phase: 'review', turnContext: { stage: 'review' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: 'salon_blind 首轮非重试 -> blind seed（禁 resume）',
      caseRecord: { id: 'case-1', template: 'salon' },
      triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind', round: 1 } },
      run: { adapter: 'agy-acp', input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind', round: 1 } } },
      expect: { eligible: true, allowResume: false, allowSeed: true, isBlindSeed: true },
    },
    {
      name: 'salon_blind 显式重审 -> ephemeral',
      caseRecord: { id: 'case-1', template: 'salon' },
      triggerPost: { kind: 'solicit', payload: { independentReview: true, explicitReviewRetry: true, phase: 'salon_blind' } },
      run: { adapter: 'agy-acp', input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: 'salon_turn -> resume + seed',
      caseRecord: { id: 'case-1', template: 'salon' },
      run: { adapter: 'agy-acp', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn', round: 2 } } },
      expect: { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'consult 非盲 -> resume + seed',
      caseRecord: { id: 'case-1', template: 'consult', config: { independentReview: false } },
      run: { adapter: 'agy-acp', input: { phase: 'consult', turnContext: { stage: 'consult' } } },
      expect: { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'consult 盲咨 -> ephemeral',
      caseRecord: { id: 'case-1', template: 'consult', config: { independentReview: true } },
      triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'consult' } },
      run: { adapter: 'agy-acp', input: { phase: 'consult', turnContext: { stage: 'consult' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: 'single 默认 ephemeral（裁减确认）',
      caseRecord: { id: 'case-1', template: 'single' },
      run: { adapter: 'agy-acp', input: { phase: 'single', turnContext: { stage: 'single' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: 'ask_reply（via 继承）-> 严禁复用',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      triggerPost: { kind: 'ask', payload: { inline: true } },
      run: { adapter: 'agy-acp', input: { phase: 'ask_reply', turnContext: { stage: 'rework', via: 'ask_reply' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: 'ask_return（via 继承 implement）-> 允许 resume',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'agy-acp', input: { phase: 'ask_return', turnContext: { stage: 'implement', via: 'ask_return' } } },
      expect: { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'handover（via 继承 rework）-> 允许接收方自身 resume',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'agy-acp', input: { phase: 'handover', turnContext: { stage: 'rework', via: 'handover' } } },
      expect: { eligible: true, allowResume: true, allowSeed: true, isBlindSeed: false },
    },
    {
      name: 'hermes-acp 暂不开自动续聊',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'hermes-acp', input: { phase: 'rework', turnContext: { stage: 'rework' } } },
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
    {
      name: '缺少 worktreeManager 退化为 ephemeral',
      caseRecord: { id: 'case-1', template: 'review_loop' },
      run: { adapter: 'agy-acp', input: { phase: 'rework', turnContext: { stage: 'rework' } } },
      worktreeManager: null,
      expect: { eligible: false, allowResume: false, allowSeed: false, isBlindSeed: false },
    },
  ];

  for (const row of matrix) {
    const res = classifySessionEligibility({
      caseRecord: row.caseRecord,
      member: baseMember,
      run: row.run,
      triggerPost: row.triggerPost ?? null,
      adapter: row.run.adapter,
      worktreeManager: row.worktreeManager === undefined ? wt : row.worktreeManager,
    });
    assert.equal(res.eligible, row.expect.eligible, `${row.name}: eligible`);
    assert.equal(res.allowResume, row.expect.allowResume, `${row.name}: allowResume`);
    assert.equal(res.allowSeed, row.expect.allowSeed, `${row.name}: allowSeed`);
    assert.equal(res.isBlindSeed, row.expect.isBlindSeed, `${row.name}: isBlindSeed`);
  }
});

test('2. P0-3 & P1-1：非 ASCII 成员稳定槽位零碰撞 + 仅从 start 控制帖识别显式 sessionKey', () => {
  const caseRecord = {
    id: 'case-abc',
    template: 'salon',
    members: [
      { id: '作者:中文', sessionKey: 'ephemeral-acp-id-overwritten' },
      { id: 'm1', sessionKey: 'agy-dir:case-abc:m2' },
      { id: '评审..号', sessionKey: 'explicit-cross-case-key' },
    ],
    posts: [
      {
        id: 1,
        kind: 'control',
        payload: {
          action: 'start',
          intent: {
            members: [
              { id: '作者:中文', workerId: 'worker' },
              { id: 'm1', workerId: 'worker' },
              { id: '评审..号', workerId: 'worker', sessionKey: 'explicit-cross-case-key' },
            ],
          },
        },
      },
    ],
  };

  assert.equal(resolveMemberSlot(caseRecord, '作者:中文'), 'm1');
  assert.equal(resolveMemberSlot(caseRecord, 'm1'), 'm2');
  assert.equal(resolveMemberSlot(caseRecord, '评审..号'), 'm3');
  assert.equal(buildAgyMemberSessionLockKey('case-abc', 'm1'), 'agy-dir:case-abc:m1');

  assert.equal(resolveExplicitStartMemberSessionKey(caseRecord, '作者:中文'), null);
  assert.equal(resolveExplicitStartMemberSessionKey(caseRecord, 'm1'), null);
  assert.equal(resolveExplicitStartMemberSessionKey(caseRecord, '评审..号'), 'explicit-cross-case-key');

  const wt = makeStubWorktrees();
  const askRes = resolveAgyPersistentSessionKey({
    caseRecord,
    member: caseRecord.members[0],
    run: { adapter: 'agy-acp', input: { phase: 'ask_reply', turnContext: { stage: 'salon_turn', via: 'ask_reply' } } },
    adapter: 'agy-acp',
    worktreeManager: wt,
  });
  assert.equal(askRes.handled, true);
  assert.equal(askRes.sessionKey, null, 'ask_reply 无显式键时绝不继承 agy-dir: 或历史运行键');

  const explicitAskRes = resolveAgyPersistentSessionKey({
    caseRecord,
    member: caseRecord.members[2],
    run: { adapter: 'agy-acp', input: { phase: 'ask_reply', turnContext: { stage: 'salon_turn', via: 'ask_reply' } } },
    adapter: 'agy-acp',
    worktreeManager: wt,
  });
  assert.equal(explicitAskRes.sessionKey, 'explicit-cross-case-key');

  // 建案无 caseId 时不合成 agy-dir:null:m1
  const draftRes = resolveAgyPersistentSessionKey({
    caseRecord: { ...caseRecord, id: null },
    member: caseRecord.members[0],
    run: { adapter: 'agy-acp', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } },
    adapter: 'agy-acp',
    worktreeManager: wt,
  });
  assert.equal(draftRes.handled, true);
  assert.equal(draftRes.sessionKey, null);
});

test('3. P0-2 & 锚点连续性：排除当前 Run、未释放 unknown 阻断、失败/漂移/未齐卷触发干净重置', () => {
  const wt = makeStubWorktrees('W:\\tmp\\wt-base');
  const workspaceDir = process.cwd();
  const execA = { model: 'gemini-helium', thoughtLevel: 'high', mode: 'auto' };
  const fpA = buildSessionFingerprint({ adapter: 'agy-acp', execution: execA, access: 'write', workspaceDir });
  const expectedDir = wt.getExpectedMemberSessionDir('case-r1', 'm1');
  const lockKey = buildAgyMemberSessionLockKey('case-r1', 'm1');

  const baseCase = {
    id: 'case-r1',
    template: 'review_loop',
    members: [{ id: 'author', adapter: 'agy-acp', access: 'write' }],
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'author' }] } } }],
    runs: [
      {
        id: 'run-1',
        memberId: 'author',
        adapter: 'agy-acp',
        access: 'write',
        status: 'completed',
        releasedAt: 1000,
        createdAt: 100,
        sessionKey: lockKey,
        binding: {
          sessionMode: 'persistent',
          sessionDir: expectedDir,
          acpSessionId: 'acp-sess-1',
          sessionFingerprint: fpA,
        },
        input: { phase: 'implement', turnContext: { stage: 'implement' } },
      },
      // 当前已预占 starting 的 rework 运行（必须被 excludeRunId 排除，不得自我 BUSY）
      {
        id: 'run-2',
        memberId: 'author',
        adapter: 'agy-acp',
        access: 'write',
        status: 'starting',
        releasedAt: null,
        createdAt: 200,
        sessionKey: lockKey,
        binding: {},
        input: { phase: 'rework', turnContext: { stage: 'rework' } },
      },
    ],
  };

  // 3a. 正常命中 resume（排除 run-2 自身）
  const planOk = resolveMemberSessionPlan({
    caseRecord: baseCase,
    member: baseCase.members[0],
    run: baseCase.runs[1],
    execution: execA,
    workspaceDir,
    worktreeManager: wt,
    excludeRunId: 'run-2',
  });
  assert.equal(planOk.mode, 'resume');
  assert.equal(planOk.resumeSessionId, 'acp-sess-1');
  assert.equal(planOk.resumedFromRunId, 'run-1');
  assert.equal(planOk.requireExistingSessionDir, true);
  assert.equal(planOk.resetStaleDir, false);

  // 3b. 指纹变更（升级 thoughtLevel -> xhigh）触发重置冷启
  const planDrift = resolveMemberSessionPlan({
    caseRecord: baseCase,
    member: baseCase.members[0],
    run: baseCase.runs[1],
    execution: { ...execA, thoughtLevel: 'xhigh' },
    workspaceDir,
    worktreeManager: wt,
    excludeRunId: 'run-2',
  });
  assert.equal(planDrift.mode, 'seed');
  assert.equal(planDrift.resetStaleDir, true);
  assert.equal(planDrift.sessionResetReason, 'fingerprint_changed');
  assert.equal(areSessionFingerprintsEqual(fpA, planDrift.sessionMeta.sessionFingerprint), false);

  // 3c. 存在其他未释放 unknown 运行 -> 抛 BUSY(session_dir_unreleased)
  const unknownCase = {
    ...baseCase,
    runs: [
      ...baseCase.runs.slice(0, 1),
      {
        id: 'run-unk',
        memberId: 'author',
        adapter: 'agy-acp',
        status: 'unknown',
        releasedAt: null,
        createdAt: 150,
        sessionKey: lockKey,
        binding: { sessionMode: 'persistent', sessionDir: expectedDir },
        input: { phase: 'rework' },
      },
      baseCase.runs[1],
    ],
  };
  assert.throws(
    () =>
      resolveMemberSessionPlan({
        caseRecord: unknownCase,
        member: unknownCase.members[0],
        run: baseCase.runs[1],
        execution: execA,
        workspaceDir,
        worktreeManager: wt,
        excludeRunId: 'run-2',
      }),
    (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'session_dir_unreleased',
  );

  // 3d. 中间存在 blocked(resume_failed) 运行 -> 绝不跳过它去复用更早的 run-1，而是触发重置冷启
  const failedMidCase = {
    ...baseCase,
    runs: [
      baseCase.runs[0],
      {
        id: 'run-mid-fail',
        memberId: 'author',
        adapter: 'agy-acp',
        status: 'blocked',
        reason: 'resume_failed',
        releasedAt: 1500,
        createdAt: 150,
        sessionKey: lockKey,
        binding: { sessionMode: 'persistent', sessionDir: expectedDir },
        input: { phase: 'rework' },
      },
      baseCase.runs[1],
    ],
  };
  const planAfterFail = resolveMemberSessionPlan({
    caseRecord: failedMidCase,
    member: failedMidCase.members[0],
    run: baseCase.runs[1],
    execution: execA,
    workspaceDir,
    worktreeManager: wt,
    excludeRunId: 'run-2',
  });
  assert.equal(planAfterFail.mode, 'seed');
  assert.equal(planAfterFail.resetStaleDir, true);
  assert.equal(planAfterFail.sessionResetReason, 'prior_resume_failed');

  // 3e. salon_blind 锚点未齐卷广播时不得复用，须触发 prior_blind_unpublished 重置
  const blindCase = {
    id: 'case-r1',
    template: 'salon',
    members: [{ id: 'author', adapter: 'agy-acp', access: 'read' }],
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'author' }] } } }],
    runs: [
      {
        id: 'run-b1',
        memberId: 'author',
        adapter: 'agy-acp',
        access: 'read',
        status: 'completed',
        releasedAt: 1000,
        createdAt: 100,
        triggerPostId: 42,
        sessionKey: lockKey,
        binding: {
          sessionMode: 'persistent',
          sessionDir: expectedDir,
          acpSessionId: 'acp-blind-1',
          sessionFingerprint: buildSessionFingerprint({ adapter: 'agy-acp', execution: execA, access: 'read', workspaceDir }),
        },
        input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } },
      },
    ],
  };
  const turnRun = { id: 'run-t2', memberId: 'author', adapter: 'agy-acp', access: 'read', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } };
  const planNoBc = resolveMemberSessionPlan({
    caseRecord: blindCase,
    member: blindCase.members[0],
    run: turnRun,
    execution: execA,
    workspaceDir,
    worktreeManager: wt,
    store: { posts: { getGatherBroadcastForSolicit: () => null } },
    excludeRunId: 'run-t2',
  });
  assert.equal(planNoBc.mode, 'seed');
  assert.equal(planNoBc.sessionResetReason, 'prior_blind_unpublished');

  const planWithBc = resolveMemberSessionPlan({
    caseRecord: blindCase,
    member: blindCase.members[0],
    run: turnRun,
    execution: execA,
    workspaceDir,
    worktreeManager: wt,
    store: { posts: { getGatherBroadcastForSolicit: (qid) => (qid === 42 ? { id: 43 } : null) } },
    excludeRunId: 'run-t2',
  });
  assert.equal(planWithBc.mode, 'resume');
  assert.equal(planWithBc.resumeSessionId, 'acp-blind-1');
});

test('4. 安全清理门禁：未释放 unknown 或在途句柄严禁删目录，闭案且停稳后立即回收', () => {
  const wt = makeStubWorktrees('W:\\tmp\\wt-base');
  const dir1 = wt.getExpectedMemberSessionDir('case-c1', 'm1');
  const closedWithUnknown = {
    id: 'case-c1',
    state: 'closed',
    members: [{ id: 'a1' }],
    runs: [
      { id: 'r1', memberId: 'a1', status: 'unknown', releasedAt: null, binding: { sessionMode: 'persistent', sessionDir: dir1 } },
    ],
  };
  assert.equal(canSafelyCleanupMemberSessionDir({ caseRecord: closedWithUnknown, memberId: 'a1' }), false);
  assert.deepEqual(cleanupClosedCaseSessionDirs({ caseRecord: closedWithUnknown, worktreeManager: wt }), []);

  const closedWithHandle = {
    id: 'case-c1',
    state: 'closed',
    members: [{ id: 'a1' }],
    runs: [
      { id: 'r1', memberId: 'a1', status: 'completed', releasedAt: 100, binding: { sessionMode: 'persistent', sessionDir: dir1 } },
    ],
  };
  const handles = new Map([['r1', {}]]);
  assert.equal(canSafelyCleanupMemberSessionDir({ caseRecord: closedWithHandle, memberId: 'a1', activeHandleRunIds: handles }), false);
  handles.delete('r1');
  assert.equal(canSafelyCleanupMemberSessionDir({ caseRecord: closedWithHandle, memberId: 'a1', activeHandleRunIds: handles }), true);

  const cleaned = cleanupClosedCaseSessionDirs({ caseRecord: closedWithHandle, worktreeManager: wt, activeHandleRunIds: handles });
  assert.deepEqual(cleaned, [{ memberId: 'a1', slot: 'm1' }]);
  assert.deepEqual(wt.cleaned, [{ caseId: 'case-c1', slot: 'm1', storedDir: dir1 }]);
});

test('5. P1-3 会话链溯源与乱序答卷差集：不漏低 ID 盲写帖、不误排除临时 ask_reply、绕过 100 帖分页', () => {
  const caseRecord = {
    id: 'case-chain',
    runs: [
      { id: 'r1', memberId: 's1', binding: { deliveredReplyPostIds: [] } },
      { id: 'r-ask', memberId: 's1', binding: { sessionMode: 'ephemeral' } },
      { id: 'r2', memberId: 's1', binding: { resumedFromRunId: 'r1', deliveredReplyPostIds: [11] } },
    ],
    // 故意留空 posts，验证定向查询 store.posts.listPostsByCaseAndKind
    posts: [],
  };
  const store = {
    posts: {
      listPostsByCaseAndKind: (_cid, kind) =>
        kind === 'reply'
          ? [
              { id: 9, kind: 'reply', fromMember: 's3', sourceRunId: 'r-s3' },
              { id: 10, kind: 'reply', fromMember: 's1', sourceRunId: 'r1' },
              { id: 11, kind: 'reply', fromMember: 's2', sourceRunId: 'r-s2' },
              { id: 12, kind: 'reply', fromMember: 's1', sourceRunId: 'r-ask' },
            ]
          : [],
    },
  };

  // Round 2（锚点 r1）：已读集合仅含自身在 r1 产出的 #10；乱序低 ID #9(s3) 与 #11(s2) 及临时 ask #12 均保留
  const p1 = collectSessionChainProvenance({ caseRecord, anchorRunId: 'r1', memberId: 's1', store });
  assert.deepEqual([...p1.chainRunIds].sort(), ['r1']);
  assert.deepEqual([...p1.seenReplyPostIds].sort((a, b) => a - b), [10]);
  const deltaR2 = filterDeltaReplies(
    [
      { id: 9, fromMember: 's3', payload: { text: 's3' } },
      { id: 10, fromMember: 's1', payload: { text: 's1' } },
      { id: 11, fromMember: 's2', payload: { text: 's2' } },
      { id: 12, fromMember: 's1', payload: { text: 'ask' } },
    ],
    p1.seenReplyPostIds,
  );
  assert.deepEqual(deltaR2.map((r) => r.id), [9, 11, 12]);

  // Round 3（锚点 r2）：链含 r2 -> r1，已完整阅读 #11 + 自身 #10；未被完整阅读的 #9 依然保留
  const p2 = collectSessionChainProvenance({ caseRecord, anchorRunId: 'r2', memberId: 's1', store });
  assert.deepEqual([...p2.seenReplyPostIds].sort((a, b) => a - b), [10, 11]);
});

test('6. P1-3 & P1-4：source-context 仅标记完整展示答卷为已读，且 omitDeliveryPatchBody 保留交付依据/范围/缺口', () => {
  const bigA = 'A'.repeat(12_000);
  const bigB = 'B'.repeat(12_000);
  const bigC = 'C'.repeat(12_000);
  const ctxTrunc = prepareCaseContext({
    caseRecord: { id: 'case-ctx', template: 'salon', segment: 1, brief: '初始简报' },
    replies: [
      { id: 21, fromMember: 'm1', payload: { text: bigA } },
      { id: 22, fromMember: 'm2', payload: { text: bigB } },
      { id: 23, fromMember: 'm3', payload: { text: bigC } },
    ],
    omitBrief: true,
    deltaHeader: '[续轮增量上下文]',
  });
  assert.equal(ctxTrunc.incomplete, true);
  assert.deepEqual(ctxTrunc.deliveredReplyPostIds, [21, 22], '被 24576 字符预算截断的 #23 绝不得标记为完整已读');
  assert.equal(ctxTrunc.sections.some((s) => s.includes('[委托简报]')), false);
  assert.equal(ctxTrunc.sections.some((s) => s.includes('[续轮增量上下文]')), true);

  // 冻结交版省略自写 diff 正文时，必须保留清单、范围外清单、范围缺口与提示
  const ctxDeliv = prepareCaseContext({
    caseRecord: { id: 'case-ctx', template: 'review_loop', segment: 1, brief: '初始简报' },
    delivery: {
      id: 30,
      sourceRunId: 'run-a1',
      payload: {
        changed: ['src/a.mjs'],
        added: ['src/b.mjs'],
        deleted: [],
        outOfScope: ['outside.txt'],
        scopeGaps: [{ kind: 'rename', oldPath: 'x.mjs', newPath: 'src/x.mjs', reason: 'cross_scope' }],
        diffText: '--- HUGE DIFF BODY ---',
      },
    },
    omitBrief: true,
    omitDeliveryPatchBody: true,
  });
  const joined = ctxDeliv.sections.join('\n');
  assert.equal(joined.includes('HUGE DIFF BODY'), false, '自写 diff 正文应省略');
  assert.equal(joined.includes('[改动文件] src/a.mjs'), true);
  assert.equal(joined.includes('outside.txt'), true);
  assert.equal(joined.includes('[范围裁剪缺口]'), true);
  assert.equal(joined.includes('[续轮省去自写补丁正文]'), true);

  // live / unavailable 交付依据必须完整保留
  const ctxLive = prepareCaseContext({
    caseRecord: { id: 'case-ctx', template: 'review_loop', segment: 1, brief: '初始简报' },
    delivery: { id: 31, sourceRunId: 'run-a1', payload: { reviewBasis: { kind: 'live', workspaceId: 'ws-1' } } },
    omitBrief: true,
    omitDeliveryPatchBody: true,
  });
  assert.equal(ctxLive.sections.join('\n').includes('主工作区实时现场交付'), true);

  // P2-2：仅有 preview 兜底（无 text/body/reportPath）的答卷允许展示，但绝不计入完整已读 deliveredReplyPostIds
  const ctxPreview = prepareCaseContext({
    caseRecord: { id: 'case-ctx', template: 'salon', segment: 1, brief: '初始简报' },
    replies: [
      { id: 41, fromMember: 'm1', payload: { text: '完整正文答卷' } },
      { id: 42, fromMember: 'm2', payload: { preview: '仅有截断预览…' } },
    ],
  });
  const previewText = ctxPreview.sections.join('\n');
  assert.equal(previewText.includes('仅有截断预览…'), true, 'preview 仍应按 R1 兜底展示');
  assert.deepEqual(ctxPreview.deliveredReplyPostIds, [41], '仅 preview 的 #42 不得进入完整已读集合');
});

test('7. 盲审回归：single 显式锁键保留、公开定向 salon_turn 阶段归一化、sourceRun 完整交付溯源', () => {
  const wt = makeStubWorktrees();
  // 7a. P1-1：single（无 id 的规范化 intent.members）仍保留显式 sessionKey 供驱动成对回显
  const singleCase = {
    id: 'case-single-lock',
    template: 'single',
    members: [{ id: 'worker', adapter: 'agy-acp', access: 'read', sessionKey: 'acp-overwritten' }],
    posts: [
      {
        id: 1,
        kind: 'control',
        payload: {
          action: 'start',
          intent: { members: [{ workerId: 'worker', sessionKey: 'cross-case-lock' }] },
        },
      },
    ],
    runs: [],
  };
  const keyRes = resolveAgyPersistentSessionKey({
    caseRecord: singleCase,
    member: singleCase.members[0],
    run: { adapter: 'agy-acp', input: { phase: 'single', turnContext: { stage: 'single' } } },
    worktreeManager: wt,
  });
  assert.equal(keyRes.handled, false, '非持久 single 交回 resolvePreStartExclusiveKeys 常规显式键路径，不干扰既有互斥');
  const planRes = resolveMemberSessionPlan({
    caseRecord: singleCase,
    member: singleCase.members[0],
    run: { id: 'r1', adapter: 'agy-acp', access: 'read', input: { phase: 'single', turnContext: { stage: 'single' } } },
    execution: { model: 'gemini-helium', thoughtLevel: 'high', mode: 'auto' },
    workspaceDir: 'W:/dev/proj',
    worktreeManager: wt,
  });
  assert.equal(planRes.mode, 'ephemeral');
  assert.equal(planRes.sessionKey, 'cross-case-lock');

  // 7b. P1-3：盲写齐卷后的公开定向续跑（phase='salon_turn', independentReview=false, 旧 tc.stage='salon_blind'）归一化为 salon_turn
  const salonNorm = classifySessionEligibility({
    caseRecord: { template: 'salon' },
    member: { id: 's1', adapter: 'agy-acp' },
    triggerPost: { kind: 'solicit', payload: { independentReview: false, phase: 'salon_turn' } },
    run: { adapter: 'agy-acp', input: { phase: 'salon_turn', turnContext: { stage: 'salon_blind', round: 2 } } },
    worktreeManager: wt,
  });
  assert.equal(salonNorm.eligible, true);
  assert.equal(salonNorm.allowResume, true);
  assert.equal(salonNorm.isBlindSeed, false);
  assert.equal(salonNorm.stage, 'salon_turn');

  // 7c. P1-2：collectSessionChainProvenance 仅收集已完整交付的 deliveredSourceRunId + mode
  const prov = collectSessionChainProvenance({
    caseRecord: {
      id: 'case-src',
      runs: [
        { id: 'r1', memberId: 'a1', binding: {} },
        { id: 'r2', memberId: 'a1', binding: { resumedFromRunId: 'r1', deliveredSourceRunId: 'run-up', deliveredSourceMode: 'default' } },
      ],
      posts: [],
    },
    anchorRunId: 'r1',
    memberId: 'a1',
  });
  assert.equal(prov.deliveredSourceKeys.has('run-up:default'), false);
  const prov2 = collectSessionChainProvenance({
    caseRecord: {
      id: 'case-src',
      runs: [
        { id: 'r1', memberId: 'a1', binding: {} },
        { id: 'r2', memberId: 'a1', binding: { resumedFromRunId: 'r1', deliveredSourceRunId: 'run-up', deliveredSourceMode: 'default' } },
      ],
      posts: [],
    },
    anchorRunId: 'r2',
    memberId: 'a1',
  });
  assert.equal(prov2.deliveredSourceKeys.has('run-up:default'), true);
  assert.equal(prov2.deliveredSourceKeys.has('run-up:changes'), false);
});

test('8. codex-gpt 轻量跨轮复用：资格判定、ephemeral、锚点/指纹/显式线程覆盖、BUSY 与无目录清理跳过', () => {
  const workspaceDir = process.cwd();
  const execA = { model: 'gpt-5.4', thoughtLevel: 'high', mode: 'auto' };
  const fpA = buildSessionFingerprint({ adapter: 'codex-gpt', execution: execA, access: 'read', workspaceDir });
  const baseMember = { id: 'g1', adapter: 'codex-gpt', access: 'read' };

  // 8a. 无 worktreeManager 仍按模板与阶段判定资格
  const eligMatrix = [
    [{ id: 'c1', template: 'review_loop' }, { adapter: 'codex-gpt', input: { phase: 'rework', turnContext: { stage: 'rework' } } }, null, { eligible: true, allowResume: true, isBlindSeed: false }],
    [{ id: 'c1', template: 'salon' }, { adapter: 'codex-gpt', input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } } }, { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } }, { eligible: true, allowResume: false, isBlindSeed: true }],
    [{ id: 'c1', template: 'salon' }, { adapter: 'codex-gpt', input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } } }, { kind: 'solicit', payload: { independentReview: true, explicitReviewRetry: true, phase: 'salon_blind' } }, { eligible: false, allowResume: false, isBlindIsolated: true }],
    [{ id: 'c1', template: 'salon', config: { ephemeral: true } }, { adapter: 'codex-gpt', input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } } }, { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } }, { eligible: false, reason: 'ephemeral' }],
    [{ id: 'c1', template: 'consult', config: { ephemeral: true } }, { adapter: 'codex-gpt', input: { phase: 'consult', turnContext: { stage: 'consult' } } }, null, { eligible: false, reason: 'ephemeral' }],
    [{ id: 'c1', template: 'consult' }, { adapter: 'codex-gpt', input: { phase: 'consult', ephemeral: true, turnContext: { stage: 'consult' } } }, null, { eligible: false, reason: 'ephemeral' }],
    [{ id: 'c1', template: 'consult', config: { independentReview: true, ephemeral: true } }, { adapter: 'codex-gpt', input: { phase: 'consult', turnContext: { stage: 'consult' } } }, null, { eligible: false, isBlindIsolated: true }],
    [{ id: 'c1', template: 'single' }, { adapter: 'codex-gpt', input: { phase: 'single', turnContext: { stage: 'single' } } }, null, { eligible: false, autoReuse: false, persistentThread: true, reason: 'single_no_auto_reuse' }],
    [{ id: 'c1', template: 'consult' }, { adapter: 'codex-gpt', input: { phase: 'ask_reply', turnContext: { stage: 'consult', via: 'ask_reply' } } }, { kind: 'ask' }, { eligible: false, isAskReply: true }],
    [{ id: 'c1', template: 'consult' }, { adapter: 'codex-gpt', input: { phase: 'ask_return', turnContext: { stage: 'consult', via: 'ask_return' } } }, null, { eligible: true, allowResume: true }],
    [{ id: 'c1', template: 'review_loop' }, { adapter: 'codex-gpt', input: { phase: 'handover', turnContext: { stage: 'rework', via: 'handover' } } }, null, { eligible: true, allowResume: true }],
  ];
  for (const [caseRec, run, triggerPost, exp] of eligMatrix) {
    const res = classifySessionEligibility({ caseRecord: caseRec, member: baseMember, run, triggerPost, adapter: 'codex-gpt', worktreeManager: null });
    assert.equal(res.eligible, exp.eligible, `codex elig ${caseRec.template}/${run.input.phase}`);
    if (exp.allowResume !== undefined) assert.equal(res.allowResume, exp.allowResume);
    if (exp.isBlindSeed !== undefined) assert.equal(res.isBlindSeed, exp.isBlindSeed);
    if (exp.isBlindIsolated !== undefined) assert.equal(res.isBlindIsolated, exp.isBlindIsolated);
    if (exp.isAskReply !== undefined) assert.equal(res.isAskReply, exp.isAskReply);
    if (exp.reason !== undefined) assert.equal(res.reason, exp.reason);
  }

  // 8b. 首次 seed 无显式键时 sessionKey=null，sessionDir=null
  const consultCase = {
    id: 'case-cx-1',
    template: 'consult',
    members: [baseMember],
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'g1' }] } } }],
    runs: [],
  };
  const nextRun = { id: 'r2', memberId: 'g1', adapter: 'codex-gpt', access: 'read', input: { phase: 'consult', turnContext: { stage: 'consult' } } };
  const seedPlan = resolveMemberSessionPlan({ caseRecord: consultCase, member: baseMember, run: nextRun, execution: execA, workspaceDir, worktreeManager: null });
  assert.equal(seedPlan.mode, 'seed');
  assert.equal(seedPlan.sessionDir, null);
  assert.equal(seedPlan.keepSessionDir, false);
  assert.equal(seedPlan.requireExistingSessionDir, false);
  assert.equal(seedPlan.resetStaleDir, false);
  assert.equal(seedPlan.sessionKey, null);

  // 8c. 正常 resume：返回 resumeSessionId/expectedLastTurnId/codex-thread: 锁键
  const r1 = {
    id: 'r1', memberId: 'g1', adapter: 'codex-gpt', access: 'read', status: 'completed', releasedAt: 1000, createdAt: 100,
    binding: { sessionMode: 'persistent', threadId: 'thr-cx-1', turnId: 'turn-cx-1', sessionFingerprint: fpA },
    input: { phase: 'consult', turnContext: { stage: 'consult' } },
  };
  const withR1 = { ...consultCase, runs: [r1, { ...nextRun, status: 'starting', releasedAt: null, createdAt: 200 }] };
  const resumePlan = resolveMemberSessionPlan({ caseRecord: withR1, member: baseMember, run: nextRun, execution: execA, workspaceDir, worktreeManager: null, excludeRunId: 'r2' });
  assert.equal(resumePlan.mode, 'resume');
  assert.equal(resumePlan.sessionDir, null);
  assert.equal(resumePlan.keepSessionDir, false);
  assert.equal(resumePlan.resumeSessionId, 'thr-cx-1');
  assert.equal(resumePlan.expectedLastTurnId, 'turn-cx-1');
  assert.equal(resumePlan.resumedFromRunId, 'r1');
  assert.equal(resumePlan.sessionKey, 'codex-thread:thr-cx-1');
  assert.equal(resumePlan.sessionMeta.sessionMode, 'persistent');
  assert.equal(resumePlan.sessionMeta.resumedFromRunId, 'r1');

  // 8d. 保留原始 start 显式跨案 sessionKey
  const withExplicitKey = {
    ...withR1,
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'g1', sessionKey: 'team:cx' }] } } }],
  };
  const explicitPlan = resolveMemberSessionPlan({ caseRecord: withExplicitKey, member: baseMember, run: nextRun, execution: execA, workspaceDir, worktreeManager: null, excludeRunId: 'r2' });
  assert.equal(explicitPlan.mode, 'resume');
  assert.equal(explicitPlan.sessionKey, 'team:cx');

  // 8e. 缺失 turnId / 指纹变更 / 显式指派不同 threadId / 中间失败 均退回 seed
  const noTurnCase = { ...consultCase, runs: [{ ...r1, binding: { ...r1.binding, turnId: undefined } }] };
  assert.equal(resolveMemberSessionPlan({ caseRecord: noTurnCase, member: baseMember, run: nextRun, execution: execA, workspaceDir }).sessionResetReason, 'prior_missing_turn_id');
  assert.equal(resolveMemberSessionPlan({ caseRecord: withR1, member: baseMember, run: nextRun, execution: { ...execA, thoughtLevel: 'xhigh' }, workspaceDir, excludeRunId: 'r2' }).sessionResetReason, 'fingerprint_changed');
  assert.equal(resolveMemberSessionPlan({ caseRecord: withR1, member: baseMember, run: { ...nextRun, input: { ...nextRun.input, threadId: 'thr-other' } }, execution: execA, workspaceDir, excludeRunId: 'r2' }).sessionResetReason, 'explicit_thread_override');
  const midFailCase = {
    ...consultCase,
    runs: [r1, { id: 'r-mid', memberId: 'g1', adapter: 'codex-gpt', status: 'blocked', reason: 'external_thread_activity', releasedAt: 1200, createdAt: 150, binding: { threadId: 'thr-cx-1' }, input: { phase: 'consult' } }],
  };
  const afterMidFail = resolveMemberSessionPlan({ caseRecord: midFailCase, member: baseMember, run: nextRun, execution: execA, workspaceDir });
  assert.equal(afterMidFail.mode, 'seed');
  assert.equal(afterMidFail.sessionResetReason, 'prior_blocked');

  // 8f. 未释放 unknown 抛 BUSY
  const unkCase = {
    ...consultCase,
    runs: [{ id: 'r-unk', memberId: 'g1', adapter: 'codex-gpt', status: 'unknown', releasedAt: null, createdAt: 100, binding: { sessionMode: 'persistent', threadId: 'thr-cx-1' }, input: { phase: 'consult' } }],
  };
  assert.throws(
    () => resolveMemberSessionPlan({ caseRecord: unkCase, member: baseMember, run: nextRun, execution: execA, workspaceDir }),
    (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'session_unreleased',
  );

  // 8g. salon_blind 未齐卷广播：预留(resolveCodexReserveTarget)与启动(resolveMemberSessionPlan)统一返 prior_blind_unpublished
  const blindCx = {
    id: 'case-cx-b', template: 'salon', members: [baseMember],
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'g1' }] } } }],
    runs: [{ ...r1, triggerPostId: 7, input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } } }],
  };
  const turnRun = { id: 'r-t2', memberId: 'g1', adapter: 'codex-gpt', access: 'read', input: { phase: 'salon_turn', turnContext: { stage: 'salon_turn' } } };
  const noBcStore = { posts: { getGatherBroadcastForSolicit: () => null } };
  const hasBcStore = { posts: { getGatherBroadcastForSolicit: (id) => (id === 7 ? { id: 8 } : null) } };
  assert.equal(resolveCodexReserveTarget({ caseRecord: blindCx, member: baseMember, run: turnRun, store: noBcStore }).sessionResetReason, 'prior_blind_unpublished');
  assert.equal(resolveCodexReserveTarget({ caseRecord: blindCx, member: baseMember, run: turnRun, store: hasBcStore }).pendingThreadId, 'thr-cx-1');
  assert.equal(evaluateCodexResumeCandidate({ caseRecord: blindCx, member: baseMember, run: turnRun, store: noBcStore }).resetReason, 'prior_blind_unpublished');
  assert.equal(resolveCodexEffectiveSessionKey({ explicitStartKey: 'team:k1', threadId: 'thr-1' }), 'team:k1');
  assert.equal(resolveCodexEffectiveSessionKey({ explicitStartKey: null, threadId: 'thr-1' }), 'codex-thread:thr-1');
  assert.equal(resolveMemberSessionPlan({ caseRecord: blindCx, member: baseMember, run: turnRun, execution: execA, workspaceDir, store: noBcStore }).sessionResetReason, 'prior_blind_unpublished');
  assert.equal(resolveMemberSessionPlan({ caseRecord: blindCx, member: baseMember, run: turnRun, execution: execA, workspaceDir, store: hasBcStore }).mode, 'resume');

  const wt = makeStubWorktrees('W:\\tmp\\wt-cx');
  const closedNoDir = { id: 'case-cx-c', state: 'closed', members: [baseMember], runs: [r1] };
  assert.deepEqual(cleanupClosedCaseSessionDirs({ caseRecord: closedNoDir, worktreeManager: wt }), []);
  assert.equal(wt.cleaned.length, 0);
});
