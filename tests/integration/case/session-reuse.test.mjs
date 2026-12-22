// tests/integration/case/session-reuse.test.mjs — 真实 WorktreeManager + CaseEngine 端到端集成测试：
// 覆盖 review_loop 跨轮 session/resume、salon 非 ASCII 槽位、ask_reply 隔离、unknown 阻断与 release 补清、resume_failed 退预算及无句柄早退清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const REAL_CONTEXT_BUILDER = Object.freeze({ prepareCaseContext, wrapSourceContextSections });

function makeAgySessionFakeDriver(handler, { probe = undefined } = {}) {
  let seq = 0;
  const calls = [];
  const driver = createFakeDriver({
    id: 'agy-acp',
    probe,
    async onStart(spec, ctx, { finish }) {
      seq += 1;
      const callIdx = seq;
      calls.push({ idx: callIdx, spec });
      const out = await handler(spec, ctx, callIdx);
      if (out?.binding && typeof ctx?.beforeSend === 'function' && out.preStartBlocked !== true) {
        await ctx.beforeSend(out.binding);
      }
      finish(out);
    },
  });
  return { driver, calls };
}

function makeDirectProject(rootDir) {
  const projDir = path.join(rootDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  return {
    project: { projectId: 'proj', root: projDir },
    workspace: { cwd: projDir, checkoutRoot: projDir, cwdRel: '', checkoutKey: `dir:${projDir}`, gitState: 'none' },
  };
}

test('1. review_loop 全闭环：implement seed -> review 盲审隔离 -> rework 命中 session/resume -> close 自动清理目录', async (t) => {
  const fake = makeAgySessionFakeDriver((spec) => {
    const stage = spec.input?.turnContext?.stage ?? spec.input?.phase;
    if (stage === 'implement') {
      assert.equal(spec.keepSessionDir, true);
      assert.equal(spec.resumeSessionId, undefined);
      assert.ok(spec.sessionDir && fs.existsSync(spec.sessionDir), 'implement 必须预建持久目录');
      fs.writeFileSync(path.join(spec.sessionDir, 'state.txt'), 'turn1', 'utf8');
      return {
        status: 'completed',
        reason: 'completed',
        binding: {
          ...(spec.sessionMeta || {}),
          sessionDir: spec.sessionDir,
          sessionId: 'acp-author-1',
          acpSessionId: 'acp-author-1',
          sessionResumed: false,
          ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
        },
        result: { preview: '实现完成', changed: ['a.js'], added: [], deleted: [], outOfScope: [] },
      };
    }
    if (stage === 'review') {
      assert.equal(spec.keepSessionDir, undefined, '盲审严禁持久化目录');
      assert.equal(spec.sessionDir, undefined);
      assert.equal(spec.resumeSessionId, undefined);
      const isSecondReview = fake.calls.filter((c) => (c.spec.input?.turnContext?.stage ?? c.spec.input?.phase) === 'review').length >= 2;
      const verdict = isSecondReview
        ? '评审通过。\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```'
        : '发现缺陷。\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```';
      return {
        status: 'completed',
        reason: 'completed',
        binding: { ...(spec.sessionMeta || {}), sessionId: `acp-rev-${fake.calls.length}`, acpSessionId: `acp-rev-${fake.calls.length}`, sessionResumed: false },
        result: { preview: verdict },
        reportText: verdict,
      };
    }
    // rework
    assert.equal(spec.keepSessionDir, true);
    assert.equal(spec.requireExistingSessionDir, true);
    assert.equal(spec.resumeSessionId, 'acp-author-1', 'rework 必须复用首轮 acpSessionId');
    assert.equal(spec.rawPrompt.includes('[续轮增量上下文]'), true, 'rework 续轮必须启用增量上下文');
    assert.equal(spec.rawPrompt.includes('[委托简报]'), false, 'rework 续轮不得重复初始简报');
    assert.equal(spec.rawPrompt.includes('发现缺陷'), true, 'rework 续轮必须包含最新评审意见');
    assert.equal(fs.readFileSync(path.join(spec.sessionDir, 'state.txt'), 'utf8'), 'turn1');
    const reworkText = '返工已修复。\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```';
    return {
      status: 'completed',
      reason: 'completed',
      binding: {
        ...(spec.sessionMeta || {}),
        sessionDir: spec.sessionDir,
        sessionId: 'acp-author-1',
        acpSessionId: 'acp-author-1',
        sessionResumed: true,
        ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
      },
      reportText: reworkText,
      result: {
        preview: reworkText,
        changed: ['a.js'],
        added: [],
        deleted: [],
        outOfScope: [],
      },
    };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-temp');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rl-reuse-1',
      template: 'review_loop',
      brief: '实现并返工测试',
      maxReworks: 1,
      maxRuns: 8,
      members: [
        { id: 'author', workerId: 'worker', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'rev1', workerId: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });

  await h.assertIdle();
  const cWaiting = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cWaiting.state, 'waiting');
  assert.equal(cWaiting.reason, 'review_approved');

  const authorRuns = cWaiting.runs.filter((r) => r.memberId === 'author');
  assert.equal(authorRuns.length, 2);
  const expectedDir = wtMgr.getExpectedMemberSessionDir(cWaiting.id, 'm1');
  assert.equal(authorRuns[0].sessionKey, `agy-dir:${cWaiting.id}:m1`);
  assert.equal(authorRuns[1].sessionKey, `agy-dir:${cWaiting.id}:m1`);
  assert.equal(authorRuns[0].binding.contextMode, 'full');
  assert.equal(authorRuns[1].binding.contextMode, 'delta');
  assert.equal(authorRuns[1].binding.sessionResumed, true);
  assert.equal(authorRuns[1].binding.resumedFromRunId, authorRuns[0].id);
  assert.equal(fs.existsSync(expectedDir), true, 'waiting 期间必须保留持久会话目录');

  // close 立即回收持久目录
  await h.controlCase({
    input: { action: 'close', requestId: 'req-rl-close-1', caseId: cWaiting.id, expectedRevision: cWaiting.revision },
  });
  assert.equal(fs.existsSync(expectedDir), false, 'close 后持久目录必须立即安全回收');
});

test('2. salon blind_parallel + 非 ASCII 成员 ID：首轮独立空目录 seed -> 齐卷后各自 resume -> close 全回收', async (t) => {
  const fake = makeAgySessionFakeDriver((spec) => {
    const stage = spec.input?.turnContext?.stage ?? spec.input?.phase;
    const sid = stage === 'salon_blind' ? `acp-${spec.memberId}-1` : spec.resumeSessionId;
    if (stage === 'salon_blind') {
      assert.equal(spec.keepSessionDir, true);
      assert.equal(spec.resumeSessionId, undefined);
      fs.writeFileSync(path.join(spec.sessionDir, 'who.txt'), spec.memberId, 'utf8');
      return {
        status: 'completed',
        reason: 'completed',
        binding: {
          ...(spec.sessionMeta || {}),
          sessionDir: spec.sessionDir,
          sessionId: sid,
          acpSessionId: sid,
          sessionResumed: false,
          ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
        },
        reportText: `${spec.memberId} 盲写意见`,
        result: { preview: `${spec.memberId} 盲写意见` },
      };
    }
    assert.equal(spec.resumeSessionId, `acp-${spec.memberId}-1`, 'salon_turn 必须复用各自盲写会话');
    assert.equal(spec.rawPrompt.includes('[续轮增量上下文]'), true, 'salon_turn 续轮必须启用增量上下文');
    assert.equal(spec.rawPrompt.includes('[委托简报]'), false, 'salon_turn 续轮不得重复初始简报');
    assert.equal(spec.rawPrompt.includes(`${spec.memberId} 盲写意见`), false, 'salon_turn 续轮不得重复回显自身盲写发言');
    const otherMember = spec.memberId === '架构:甲' ? '安全:乙' : '架构:甲';
    assert.equal(spec.rawPrompt.includes(`${otherMember} 盲写意见`), true, 'salon_turn 续轮必须包含同伴盲写发言');
    assert.equal(fs.readFileSync(path.join(spec.sessionDir, 'who.txt'), 'utf8'), spec.memberId);
    const doneText = `${spec.memberId} 收敛。\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``;
    return {
      status: 'completed',
      reason: 'completed',
      binding: {
        ...(spec.sessionMeta || {}),
        sessionDir: spec.sessionDir,
        sessionId: sid,
        acpSessionId: sid,
        sessionResumed: true,
        ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
      },
      reportText: doneText,
      result: { preview: doneText },
    };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-salon');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-salon-reuse-1',
      template: 'salon',
      startMode: 'blind_parallel',
      brief: '中文成员研讨',
      maxRuns: 8,
      members: [
        { id: '架构:甲', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read' },
        { id: '安全:乙', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read' },
      ],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });

  await h.assertIdle();
  const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.state, 'waiting');
  // P2-1：外层严格校验收敛原因、全部运行 completed、公开轮数量及实际 resumedFromRunId，杜绝 fakeDriver 吞错假绿
  assert.equal(c.exit?.reason, 'salon_converged');
  assert.equal(c.runs.length, 4);
  assert.equal(c.runs.every((r) => r.status === 'completed'), true);
  const blindRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_blind');
  const turnRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_turn');
  assert.equal(blindRuns.length, 2);
  assert.equal(turnRuns.length, 2);
  for (const tr of turnRuns) {
    const matchingBlind = blindRuns.find((br) => br.memberId === tr.memberId);
    assert.ok(matchingBlind);
    assert.equal(tr.binding.sessionResumed, true);
    assert.equal(tr.binding.resumedFromRunId, matchingBlind.id);
    assert.equal(tr.binding.contextMode, 'delta');
  }
  const dir1 = wtMgr.getExpectedMemberSessionDir(c.id, 'm1');
  const dir2 = wtMgr.getExpectedMemberSessionDir(c.id, 'm2');
  assert.notEqual(dir1, dir2);
  assert.equal(fs.existsSync(dir1), true);
  assert.equal(fs.existsSync(dir2), true);

  await h.controlCase({
    input: { action: 'close', requestId: 'req-salon-close-1', caseId: c.id, expectedRevision: c.revision },
  });
  assert.equal(fs.existsSync(dir1), false);
  assert.equal(fs.existsSync(dir2), false);
});

test('3. unknown 遗留硬红线 + release 延迟补清 + single 默认 ephemeral 零目录', async (t) => {
  let runNum = 0;
  const fake = makeAgySessionFakeDriver((spec) => {
    runNum += 1;
    if (spec.input?.phase === 'single' || spec.input?.turnContext?.stage === 'single') {
      assert.equal(spec.keepSessionDir, undefined, 'single 必须默认 ephemeral');
      assert.equal(spec.sessionDir, undefined);
      return { status: 'completed', reason: 'completed', binding: { sessionId: 'acp-single-1', acpSessionId: 'acp-single-1' }, result: { preview: 'ok', reportText: 'ok' } };
    }
    if (runNum === 2) {
      return {
        status: 'unknown',
        reason: 'stop_proof_incomplete',
        binding: {
          ...(spec.sessionMeta || {}),
          sessionDir: spec.sessionDir,
          sessionId: 'acp-c-unk',
          acpSessionId: 'acp-c-unk',
          sessionResumed: false,
          ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
        },
        result: { preview: 'unknown' },
      };
    }
    return { status: 'completed', reason: 'completed', binding: {}, result: { preview: 'ok' } };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-unk');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  // 3a. single 默认 ephemeral
  const s1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-single-ephem',
      template: 'single',
      brief: '一次性查询',
      members: [{ id: 'm1', workerId: 'worker', role: 'worker', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  assert.equal(fs.existsSync(wtMgr.getExpectedMemberSessionDir(s1.receipt.caseId, 'm1')), false);

  // 3b. consult 落 unknown -> close 严禁删目录 -> release 后立即补清
  const c1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-consult-unk',
      template: 'consult',
      brief: '咨询停稳异常',
      members: [{ id: 'a1', workerId: 'worker', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  const cAfter = h.store.getCase(c1.receipt.caseId, { viewer: 'internal_gather' });
  const unkRun = cAfter.runs[0];
  assert.equal(unkRun.status, 'unknown');
  const dirA1 = wtMgr.getExpectedMemberSessionDir(cAfter.id, 'm1');
  assert.equal(fs.existsSync(dirA1), true);

  const closed = await h.controlCase({
    input: { action: 'close', requestId: 'req-consult-close', caseId: cAfter.id, expectedRevision: cAfter.revision },
  });
  assert.equal(fs.existsSync(dirA1), true, '未释放 unknown 存在时 close 严禁删除持久目录');

  await h.controlCase({
    input: {
      action: 'release',
      requestId: 'req-consult-rel',
      caseId: cAfter.id,
      expectedRevision: closed.case.revision,
      runId: unkRun.id,
      confirmedStopped: true,
    },
  });
  assert.equal(fs.existsSync(dirA1), false, '已闭案且显式 release 后必须立即回收持久目录');
});

test('4. P1-2 resume_failed 启前阻断退预算 + 下次合法续轮自动重置冷启，且 P1-5 无句柄早退补清闭案目录', async (t) => {
  const fake = makeAgySessionFakeDriver((spec, _ctx, idx) => {
    const sid = `acp-c-${idx}`;
    return {
      status: 'completed',
      reason: 'completed',
      binding: {
        ...(spec.sessionMeta || {}),
        sessionDir: spec.sessionDir,
        sessionId: sid,
        acpSessionId: sid,
        sessionResumed: Boolean(spec.resumeSessionId),
        ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
      },
      result: { preview: `turn-${idx}`, reportText: `turn-${idx}` },
    };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-resfail');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-c-rf-1',
      template: 'consult',
      brief: '测试 resume_failed 退预算与恢复',
      maxRuns: 4,
      members: [{ id: 'a1', workerId: 'worker', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  let c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const remAfterT1 = c.remainingRuns;
  const dirA1 = wtMgr.getExpectedMemberSessionDir(c.id, 'm1');
  assert.equal(fs.existsSync(dirA1), true);

  // 手动删除持久目录模拟现场丢失
  fs.rmSync(dirA1, { recursive: true, force: true });

  // Turn 2：目录缺失 -> 启前阻断 blocked/resume_failed 且退回预算，绝不静默建空目录
  await h.resume({ requestId: 'req-c-rf-2', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问 1' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  const t2 = c.runs[1];
  assert.equal(t2.status, 'blocked');
  assert.equal(t2.reason, 'resume_failed');
  assert.equal(c.remainingRuns, remAfterT1, 'resume_failed 未投递必须退回预算');
  assert.equal(fs.existsSync(dirA1), false, 'resume_failed 绝不得静默重建空目录');

  // Turn 3：显式再 resume -> 见上次 blocked/resume_failed，自动冷启 session/new 并记录 sessionResetReason
  await h.resume({ requestId: 'req-c-rf-3', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问 2' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  const t3 = c.runs[2];
  assert.equal(t3.status, 'completed');
  assert.equal(t3.binding.sessionResumed, false);
  assert.equal(t3.binding.sessionResetReason, 'prior_resume_failed');
  assert.equal(fs.existsSync(dirA1), true);

  // P1-5：模拟在途准备期被 close -> 无句柄发送前取消后仍须自动补清目录
  const prepGate = createGate();
  let gatePrep = false;
  const origResolveCaps = h.driverRegistry.resolveEffectiveCapabilities.bind(h.driverRegistry);
  h.driverRegistry.resolveEffectiveCapabilities = async (...args) => {
    if (gatePrep) {
      await prepGate.hold();
    }
    return origResolveCaps(...args);
  };
  gatePrep = true;
  await h.resume({ requestId: 'req-c-rf-4', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问 3' });
  await prepGate.entered;
  const cMid = h.store.getCase(c.id, { viewer: 'internal_gather' });
  // 此时 run-4 处于 starting（卡在驱动预检），close 会因存在活跃运行而跳过删除
  await h.controlCase({
    input: { action: 'close', requestId: 'req-c-rf-close', caseId: c.id, expectedRevision: cMid.revision },
  });
  assert.equal(fs.existsSync(dirA1), true, 'run-4 仍在 starting 时 close 不得提前删目录');

  // 放行预检 -> run-4 因 Case 已关闭走无句柄发送前取消 -> 自动补清目录
  prepGate.release();
  await h.assertIdle();
  assert.equal(fs.existsSync(dirA1), false, '无句柄发送前取消完成后必须自动补清已闭案目录');
});

test('5. ask_reply 严格隔离不污染被问者持久锚点，且 ask_return 命中原提问者 session/resume', async (t) => {
  const seen = [];
  const fake = makeAgySessionFakeDriver((spec) => {
    const phase = spec.input?.phase ?? spec.input?.turnContext?.stage;
    seen.push({
      memberId: spec.memberId,
      phase,
      via: spec.input?.turnContext?.via ?? null,
      keepSessionDir: spec.keepSessionDir ?? false,
      resumeSessionId: spec.resumeSessionId ?? null,
      sessionKey: spec.sessionKey ?? null,
    });
    if (phase === 'ask_reply') {
      assert.equal(spec.keepSessionDir, undefined, 'ask_reply 绝不得挂载持久目录');
      assert.equal(spec.sessionDir, undefined);
      assert.equal(spec.resumeSessionId, undefined);
      return {
        status: 'completed',
        reason: 'completed',
        binding: { ...(spec.sessionMeta || {}), sessionId: 'acp-ask-ephem', acpSessionId: 'acp-ask-ephem', sessionResumed: false },
        reportText: '同伴答疑内容',
        result: { preview: '同伴答疑内容' },
      };
    }
    if (phase === 'salon_turn' && spec.memberId === 'p1' && seen.filter((s) => s.memberId === 'p1').length === 1) {
      const askAction = '求助 p2。\n```ovsr-action\n{"action":"ask_peer","to":["p2"],"question":"确认接口"}\n```';
      return {
        status: 'completed',
        reason: 'completed',
        binding: {
          ...(spec.sessionMeta || {}),
          sessionDir: spec.sessionDir,
          sessionId: 'acp-p1-main',
          acpSessionId: 'acp-p1-main',
          sessionResumed: false,
          ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
        },
        reportText: askAction,
        result: { preview: askAction },
      };
    }
    if (phase === 'ask_return') {
      assert.equal(spec.resumeSessionId, 'acp-p1-main', 'ask_return 必须恢复发问者 p1 原会话');
      const done = '收到答复收敛。\n```ovsr-action\n{"action":"complete"}\n```';
      return {
        status: 'completed',
        reason: 'completed',
        binding: {
          ...(spec.sessionMeta || {}),
          sessionDir: spec.sessionDir,
          sessionId: 'acp-p1-main',
          acpSessionId: 'acp-p1-main',
          sessionResumed: true,
          ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
        },
        reportText: done,
        result: { preview: done },
      };
    }
    // p2 首轮 salon_turn（在被 ask_reply 之后！仍须干净建立 p2 自己的持久会话，不被 ask_reply 污染）
    assert.equal(spec.memberId, 'p2');
    assert.equal(spec.resumeSessionId, undefined);
    assert.equal(spec.keepSessionDir, true);
    const doneP2 = 'p2 同意收敛。\n```ovsr-action\n{"action":"complete"}\n```';
    return {
      status: 'completed',
      reason: 'completed',
      binding: {
        ...(spec.sessionMeta || {}),
        sessionDir: spec.sessionDir,
        sessionId: 'acp-p2-main',
        acpSessionId: 'acp-p2-main',
        sessionResumed: false,
        ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}),
      },
      reportText: doneP2,
      result: { preview: doneP2 },
    };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-ask');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-salon-ask-1',
      template: 'salon',
      startMode: 'sequential',
      peerMode: 'end_turn',
      brief: '求助与返航复用验证',
      maxRuns: 8,
      members: [
        { id: 'p1', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read', canAsk: ['p2'] },
        { id: 'p2', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read' },
      ],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.state, 'waiting');
  assert.equal(c.exit?.reason, 'salon_converged');
  assert.equal(c.runs.every((r) => r.status === 'completed'), true);
  assert.ok(seen.some((s) => s.phase === 'ask_reply' && s.memberId === 'p2' && s.keepSessionDir === false));
  assert.ok(seen.some((s) => s.phase === 'ask_return' && s.memberId === 'p1' && s.resumeSessionId === 'acp-p1-main'));
});

function wrapRealAgyDriver(worktrees, spawnProcess) {
  const raw = createAgyAcp({ worktrees, resolveExe: async () => 'agy.exe', spawnProcess });
  const caps = { direct: true, worktree: true, read: true, write: true, images: true, inlinePeer: true };
  return { id: 'agy-acp', capabilities: caps, probe: async () => ({ available: true, capabilities: caps }), start: (s, c) => raw.start(s, c) };
}

test('6. P1-1 回归（真实 Store + 真实 agy-acp 驱动）：single 显式 sessionKey 握手后不被覆写，跨案同键并发严格 BUSY', async (t) => {
  const promptGate = createGate();
  let inFlightPrompts = 0;
  let maxConcurrentPrompts = 0;
  let sidSeq = 0;

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-single-lock');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const agyDriver = wrapRealAgyDriver(wtMgr, () => createFakeAcpProcess((msg, io) => {
    if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    else if (msg.method === 'session/new') {
      sidSeq += 1;
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-single-${sidSeq}`, configOptions: [] } });
    } else if (msg.method === 'session/prompt') {
      inFlightPrompts += 1;
      maxConcurrentPrompts = Math.max(maxConcurrentPrompts, inFlightPrompts);
      void promptGate.hold().then(() => {
        inFlightPrompts -= 1;
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
    } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
  }));

  const h = createEngineHarness(t, { drivers: [agyDriver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const first = await h.startCase({
    input: {
      action: 'start', requestId: 'req-s-lock-1', template: 'single', brief: '任务一',
      members: [{ id: 'w1', workerId: 'worker', role: 'worker', purpose: 'research', access: 'read', sessionKey: 'cross-case-lock' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await promptGate.entered;

  // 握手完成后账本 sessionKey 仍须锁定为 cross-case-lock（绝不被覆写为 acp-single-1）
  const c1Mid = h.store.getCase(first.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c1Mid.runs[0].binding.acpSessionId, 'acp-single-1');
  assert.equal(c1Mid.runs[0].sessionKey, 'cross-case-lock');

  // 第二个同显式 sessionKey 委托必须被 BUSY 拒绝
  await assert.rejects(
    () => h.startCase({
      input: {
        action: 'start', requestId: 'req-s-lock-2', template: 'single', brief: '任务二',
        members: [{ id: 'w1', workerId: 'worker', role: 'worker', purpose: 'research', access: 'read', sessionKey: 'cross-case-lock' }],
        workspace: { mode: 'direct' },
      },
      project,
      workspace,
    }),
    (err) => err?.code === ERROR_CODES.BUSY,
  );
  assert.equal(maxConcurrentPrompts, 1);

  promptGate.release();
  await h.assertIdle();
  assert.equal(h.store.getCase(first.receipt.caseId).runs[0].status, 'completed');
});

test('7. P1-2 回归（真实 agy-acp 驱动）：上游 running 缺报告时续轮不得跳过 sourceRun，完整交付后下轮再省略', async (t) => {
  const upstreamGate = createGate();
  const seenPrompts = [];
  let sidSeq = 0;

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-src-delta');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const agyDriver = wrapRealAgyDriver(wtMgr, () => createFakeAcpProcess((msg, io) => {
    if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    else if (msg.method === 'session/new') {
      sidSeq += 1;
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-src-${sidSeq}`, configOptions: [] } });
    } else if (msg.method === 'session/resume') {
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } });
    } else if (msg.method === 'session/prompt') {
      const txt = msg.params.prompt.map((b) => b.text || '').join('\n');
      seenPrompts.push(txt);
      const reply = (body) => {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: body } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      };
      if (txt.includes('上游生成报告')) {
        void upstreamGate.hold().then(() => reply('UPSTREAM_SECRET_REPORT_42'));
      } else {
        reply('下游结论');
      }
    } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
  }));

  const h = createEngineHarness(t, { drivers: [agyDriver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  // 启动上游运行并停在 running 态（尚无 report.md）
  const up = await h.startCase({
    input: {
      action: 'start', requestId: 'req-up-1', template: 'single', brief: '上游生成报告',
      members: [{ id: 'u1', workerId: 'worker', role: 'worker', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await upstreamGate.entered;
  const upRunId = up.receipt.runId;

  // 下游非盲 consult 首轮：上游仍 running -> 收到缺口，不得标记 deliveredSourceRunId
  const down = await h.startCase({
    input: {
      action: 'start', requestId: 'req-down-1', template: 'consult', brief: '下游分析', sourceRunId: upRunId, maxRuns: 5,
      members: [{ id: 'a1', workerId: 'worker', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  // 等待下游 Turn 1 完成（上游仍受 gate 挂起）
  for (let i = 0; i < 80; i += 1) {
    const dc = h.store.getCase(down.receipt.caseId, { viewer: 'internal_gather' });
    if (dc.runs[0]?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  let dc = h.store.getCase(down.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(dc.runs[0].status, 'completed');
  assert.equal(dc.runs[0].binding.deliveredSourceRunId, undefined, '上游未完成缺报告时绝不得记录已交付来源');

  // 放行上游 -> 落盘 UPSTREAM_SECRET_REPORT_42
  upstreamGate.release();
  await h.assertIdle();
  assert.equal(h.store.getRun(upRunId).status, 'completed');

  // 下游 Turn 2（session/resume）：必须重新注入并读到上游完整报告，随后记录 deliveredSourceRunId
  dc = h.store.getCase(down.receipt.caseId, { viewer: 'internal_gather' });
  await h.resume({ requestId: 'req-down-2', caseId: dc.id, expectedRevision: dc.revision, next: 'continue', message: '复核上游报告' });
  await h.assertIdle();
  dc = h.store.getCase(down.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(dc.runs[1].status, 'completed');
  assert.equal(dc.runs[1].binding.sessionResumed, true);
  assert.equal(dc.runs[1].binding.deliveredSourceRunId, upRunId);
  assert.equal(seenPrompts.at(-1).includes('UPSTREAM_SECRET_REPORT_42'), true, 'Turn 2 必须拿到后到的上游报告正文');

  // 下游 Turn 3（session/resume）：链内已完整交付该 sourceRun，此时才省略
  await h.resume({ requestId: 'req-down-3', caseId: dc.id, expectedRevision: dc.revision, next: 'continue', message: '补充总结' });
  await h.assertIdle();
  dc = h.store.getCase(down.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(dc.runs[2].status, 'completed');
  assert.equal(dc.runs[2].binding.sessionResumed, true);
  assert.equal(seenPrompts.at(-1).includes('UPSTREAM_SECRET_REPORT_42'), false, '已完整交付后的 Turn 3 应省略重复上游报告');
});

test('8. P1-3 回归：salon blind_parallel 齐卷 ask_human 后定向续跑命中主会话 resume，且下一公开轮承接同一连续链', async (t) => {
  const seen = [];
  const fake = makeAgySessionFakeDriver((spec) => {
    const stage = spec.input?.turnContext?.stage ?? spec.input?.phase;
    seen.push({ memberId: spec.memberId, stage, phase: spec.input?.phase, resumeSessionId: spec.resumeSessionId ?? null, keepSessionDir: spec.keepSessionDir ?? false, prompt: spec.rawPrompt });
    const sid = stage === 'salon_blind' ? `acp-${spec.memberId}-1` : spec.resumeSessionId;
    if (stage === 'salon_blind') {
      const body = spec.memberId === '架构:甲'
        ? '甲盲写意见。\n```ovsr-action\n{"action":"ask_human","question":"需要拍板边界"}\n```'
        : '乙盲写意见。';
      return {
        status: 'completed', reason: 'completed', reportText: body, result: { preview: body },
        binding: { ...(spec.sessionMeta || {}), sessionDir: spec.sessionDir, sessionId: sid, acpSessionId: sid, sessionResumed: false, ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}) },
      };
    }
    assert.equal(stage, 'salon_turn', '齐卷后定向续跑必须归一化为 salon_turn');
    assert.equal(spec.resumeSessionId, `acp-${spec.memberId}-1`, '公开续跑必须恢复各自盲写主会话');
    const body = seen.filter((x) => x.stage === 'salon_turn').length >= 3
      ? `${spec.memberId} 同意收敛。\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``
      : `${spec.memberId} 已按补充指令处理。`;
    return {
      status: 'completed', reason: 'completed', reportText: body, result: { preview: body },
      binding: { ...(spec.sessionMeta || {}), sessionDir: spec.sessionDir, sessionId: sid, acpSessionId: sid, sessionResumed: true, ...(spec.sessionKey ? { sessionKey: spec.sessionKey } : {}) },
    };
  });

  const wtTemp = path.join(createEngineHarness(t).rootDir, 'wt-salon-target');
  const wtMgr = createWorktreeManager({ baseTempDir: wtTemp });
  const h = createEngineHarness(t, { drivers: [fake.driver], worktreeManager: wtMgr, contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-sal-t-1', template: 'salon', startMode: 'blind_parallel', brief: '定向续跑测试', maxRuns: 8,
      members: [
        { id: '架构:甲', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read' },
        { id: '安全:乙', workerId: 'worker', role: 'peer', purpose: 'research', access: 'read' },
      ],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  let c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.exit?.reason, 'ask_human');

  // 主持者定向续跑 架构:甲 并附补充指令
  await h.resume({
    requestId: 'req-sal-t-2', caseId: c.id, expectedRevision: c.revision,
    next: 'continue', targetMembers: ['架构:甲'], message: '主持者补充指令-ALPHA',
  });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  assert.equal(c.runs.every((r) => r.status === 'completed'), true);
  const aRuns = c.runs.filter((r) => r.memberId === '架构:甲');
  assert.ok(aRuns.length >= 3, '定向续跑后应继续轮转并再次轮到 架构:甲');
  assert.equal(aRuns[1].input.turnContext.stage, 'salon_turn');
  assert.equal(aRuns[1].binding.sessionMode, 'persistent');
  assert.equal(aRuns[1].binding.sessionResumed, true);
  assert.equal(aRuns[1].binding.resumedFromRunId, aRuns[0].id);
  assert.equal(aRuns[2].binding.resumedFromRunId, aRuns[1].id, '后续公开轮必须承接含补充指令的定向续跑会话链');
  assert.equal(seen.some((x) => x.memberId === '架构:甲' && x.stage === 'salon_turn' && x.prompt.includes('主持者补充指令-ALPHA')), true);
});
