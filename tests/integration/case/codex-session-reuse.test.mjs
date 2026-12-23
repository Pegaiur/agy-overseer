// tests/integration/case/codex-session-reuse.test.mjs — 端到端集成测试：
// 覆盖 codex-gpt 轻量跨轮 thread/resume（无磁盘目录）、salon_blind -> salon_turn delta 上下文、
// 非盲 consult 跨轮复用、expectedLastTurnId 连续性核验、external_thread_activity 退回冷启与显式线程/锁键保护。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const REAL_CONTEXT_BUILDER = Object.freeze({ prepareCaseContext, wrapSourceContextSections });

function makeDirectProject(rootDir) {
  const projDir = path.join(rootDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  return {
    project: { projectId: 'proj', root: projDir },
    workspace: { cwd: projDir, checkoutRoot: projDir, cwdRel: '', checkoutKey: `dir:${projDir}`, gitState: 'none' },
  };
}

function wrapRealCodexDriver(handler) {
  const raw = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => handler(),
  });
  const caps = { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false };
  return {
    id: 'codex-gpt',
    capabilities: caps,
    probe: async () => ({ available: true, capabilities: caps }),
    start: (spec, ctx) => raw.start(spec, ctx),
    reconcileRun: (p) => raw.reconcileRun(p),
  };
}

test('1. codex-gpt salon_blind -> salon_turn：跨轮自动 thread/resume、delta 上下文与通用“同一会话”文案', async (t) => {
  const threads = new Map(); // threadId -> { turns: [{ id, text }] }
  let tidSeq = 0;
  let turnSeq = 0;
  const seenCalls = [];

  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    let activeTurnId = null;
    return createCodexRpcMock({
      initialize: {},
      'project/list': { data: [] },
      'thread/name/set': {},
      'thread/start': (params) => {
        tidSeq += 1;
        activeTid = `thr-sal-${tidSeq}`;
        threads.set(activeTid, { turns: [] });
        seenCalls.push({ method: 'thread/start', threadId: activeTid, ephemeral: params.ephemeral });
        return { thread: { id: activeTid, ephemeral: params.ephemeral } };
      },
      'thread/read': (params) => {
        const rec = threads.get(params.threadId);
        return { thread: { id: params.threadId, status: 'idle', turns: rec ? rec.turns.map((x) => ({ id: x.id, status: 'completed', items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }] })) : [] } };
      },
      'thread/resume': (params) => {
        activeTid = params.threadId;
        seenCalls.push({ method: 'thread/resume', threadId: activeTid });
        return { thread: { id: activeTid, status: 'idle' } };
      },
      'turn/start': (params, io) => {
        turnSeq += 1;
        activeTurnId = `turn-sal-${turnSeq}`;
        const promptText = params.input.map((b) => b.text || '').join('\n');
        const isBlind = promptText.includes('独立盲写回合');
        const memberTag = promptText.includes('成员 g1') ? 'g1' : 'g2';
        const reply = isBlind
          ? `${memberTag} 盲写核心观点`
          : `${memberTag} 已阅读同伴意见收敛。\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``;
        threads.get(activeTid).turns.push({ id: activeTurnId, text: reply });
        seenCalls.push({ method: 'turn/start', threadId: activeTid, turnId: activeTurnId, isBlind, memberTag, promptText });
        const emittedTurnId = activeTurnId;
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId: emittedTurnId,
            turn: {
              id: emittedTurnId,
              status: 'completed',
              items: [{ id: `a-${emittedTurnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }],
            },
          });
        });
        return { turn: { id: emittedTurnId } };
      },
    });
  });

  const h = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-cx-sal-1',
      template: 'salon',
      startMode: 'blind_parallel',
      brief: 'Codex 盲写续聊验证',
      maxRuns: 8,
      members: [
        { id: 'g1', workerId: 'gpt-expert', role: 'peer', purpose: 'research', access: 'read' },
        { id: 'g2', workerId: 'gpt-expert', role: 'peer', purpose: 'research', access: 'read' },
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
  assert.equal(c.runs.length, 4);
  assert.equal(c.runs.every((r) => r.status === 'completed'), true);

  const blindStarts = seenCalls.filter((x) => x.method === 'thread/start');
  assert.equal(blindStarts.length, 2);
  assert.ok(blindStarts.every((x) => x.ephemeral === false), '正常 salon_blind 首轮须创建持久线程作为复用种子');

  const resumes = seenCalls.filter((x) => x.method === 'thread/resume');
  assert.equal(resumes.length, 2, '齐卷后公开轮必须各自 thread/resume');

  const publicTurns = seenCalls.filter((x) => x.method === 'turn/start' && !x.isBlind);
  assert.equal(publicTurns.length, 2);
  for (const pt of publicTurns) {
    assert.equal(pt.promptText.includes('本轮已恢复同一会话'), true, 'delta 提示须使用通用“同一会话”');
    assert.equal(pt.promptText.includes('同一 ACP 会话'), false);
    assert.equal(pt.promptText.includes('[委托简报]'), false, '续轮不应重复初始简报');
    const selfBlind = `${pt.memberTag} 盲写核心观点`;
    const otherBlind = `${pt.memberTag === 'g1' ? 'g2' : 'g1'} 盲写核心观点`;
    assert.equal(pt.promptText.includes(selfBlind), false, '续轮应过滤自身盲写答卷');
    assert.equal(pt.promptText.includes(otherBlind), true, '续轮须包含同伴盲写答卷');
  }

  const blindRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_blind');
  const turnRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_turn');
  for (const tr of turnRuns) {
    const br = blindRuns.find((b) => b.memberId === tr.memberId);
    assert.equal(tr.binding.sessionMode, 'persistent');
    assert.equal(tr.binding.resumedFromRunId, br.id);
    assert.equal(tr.binding.contextMode, 'delta');
    assert.equal(tr.binding.threadId, br.binding.threadId);
    assert.equal(tr.sessionKey, `codex-thread:${br.binding.threadId}`);
    assert.equal(tr.binding.sessionDir, undefined);
    assert.equal(tr.binding.sessionResetReason, undefined, '盲写齐卷同事务预留的公开轮严禁残留 prior_blind_unpublished');
  }
});

test('2. 非盲 consult：显式跨案锁保留、external_thread_activity 后退回冷启、显式 threadId 不覆盖与 ephemeral 禁复用', async (t) => {
  const threads = new Map();
  let tidSeq = 0;
  let turnSeq = 0;
  let injectExternalTurnOnNextResume = false;
  const seenEvents = [];

  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    return createCodexRpcMock({
      initialize: {},
      'project/list': { data: [] },
      'thread/name/set': {},
      'thread/start': (params) => {
        tidSeq += 1;
        activeTid = `thr-c-${tidSeq}`;
        threads.set(activeTid, { turns: [] });
        seenEvents.push({ method: 'thread/start', threadId: activeTid, ephemeral: params.ephemeral });
        return { thread: { id: activeTid, ephemeral: params.ephemeral } };
      },
      'thread/read': (params) => {
        const rec = threads.get(params.threadId) || { turns: [] };
        if (injectExternalTurnOnNextResume) {
          injectExternalTurnOnNextResume = false;
          rec.turns.push({ id: 'turn-external-999', text: '桌面端外部插话' });
        }
        return { thread: { id: params.threadId, status: 'idle', turns: rec.turns.map((x) => ({ id: x.id, status: 'completed', items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }] })) } };
      },
      'thread/resume': (params) => {
        activeTid = params.threadId;
        seenEvents.push({ method: 'thread/resume', threadId: activeTid });
        if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, status: 'idle' } };
      },
      'turn/start': (params, io) => {
        turnSeq += 1;
        const turnId = `turn-c-${turnSeq}`;
        const reply = `reply-${turnId}`;
        const rec = threads.get(activeTid);
        rec.turns.push({ id: turnId, text: reply });
        seenEvents.push({ method: 'turn/start', threadId: activeTid, turnId, prompt: params.input.map((b) => b.text || '').join('\n') });
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: [{ id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }],
            },
          });
        });
        return { turn: { id: turnId } };
      },
    });
  });

  const h = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  // 2a. 非盲 consult 显式 ephemeral: false 保留持久跨轮复用与显式跨案 sessionKey
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-cx-c1',
      template: 'consult',
      ephemeral: false,
      brief: 'Codex 连续咨询',
      maxRuns: 8,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'team:cx-main' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  let c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.runs[0].status, 'completed');
  assert.equal(c.runs[0].sessionKey, 'team:cx-main');
  assert.equal(c.runs[0].binding.sessionMode, 'persistent');
  const firstThreadId = c.runs[0].binding.threadId;

  // Turn 2：自动 resume 原线程且保留显式锁键 team:cx-main
  await h.resume({ requestId: 'req-cx-c2', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问一' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  assert.equal(c.runs[1].status, 'completed');
  assert.equal(c.runs[1].binding.threadId, firstThreadId);
  assert.equal(c.runs[1].binding.resumedFromRunId, c.runs[0].id);
  assert.equal(c.runs[1].binding.contextMode, 'delta');
  assert.equal(c.runs[1].sessionKey, 'team:cx-main');

  // Turn 3：模拟桌面端外部新增轮次 -> checkThreadContinuity 诚实阻断（不静默新开线程）
  injectExternalTurnOnNextResume = true;
  await h.resume({ requestId: 'req-cx-c3', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问二' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  assert.equal(c.runs[2].status, 'blocked');
  assert.equal(c.runs[2].reason, 'external_thread_activity');

  // Turn 4：前轮 blocked 后自动退回冷启 seed（新线程、full 上下文、记录 sessionResetReason='prior_blocked'）
  await h.resume({ requestId: 'req-cx-c4', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问三' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  assert.equal(c.runs[3].status, 'completed');
  assert.notEqual(c.runs[3].binding.threadId, firstThreadId);
  assert.equal(c.runs[3].binding.contextMode, 'full');
  assert.equal(c.runs[3].binding.sessionResetReason, 'prior_blocked');
  assert.equal(c.runs[3].sessionKey, 'team:cx-main');

  // 2a-extra. 显式 run.input.threadId 指派不同线程时，prepareRunSpec 绝不强行覆盖，且不透传旧 expectedLastTurnId
  const dispatcher = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    contextBuilder: REAL_CONTEXT_BUILDER,
    instanceId: 'inst-override-check',
  });
  const overrideSpec = dispatcher.prepareRunSpec({
    caseRecord: c,
    member: c.members[0],
    run: {
      id: 'run-override-check',
      caseId: c.id,
      segment: c.segment,
      memberId: c.members[0].id,
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      execution: c.runs[3].execution,
      input: { phase: 'consult', turnContext: { stage: 'consult' }, threadId: 'thr-caller-explicit' },
    },
    triggerPost: null,
    workspaceInfo: { mode: 'direct', workspaceId: null, workspace: { effectiveIsolation: 'direct', ...workspace }, workspaceAttach: null },
    driverEffectiveCaps: { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false },
  });
  assert.equal(overrideSpec.spec.input.threadId, 'thr-caller-explicit');
  assert.equal(overrideSpec.spec.expectedLastTurnId, undefined);
  assert.equal(overrideSpec.spec.sessionMeta.contextMode, 'full');
  assert.equal(overrideSpec.spec.sessionMeta.sessionResetReason, 'explicit_thread_override');

  // 2b. 显式 ephemeral: true 禁用复用，每次独立临时线程
  const eph = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-cx-eph1',
      template: 'consult',
      ephemeral: true,
      brief: '临时咨询',
      maxRuns: 4,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  let ec = h.store.getCase(eph.receipt.caseId, { viewer: 'internal_gather' });
  await h.resume({ requestId: 'req-cx-eph2', caseId: ec.id, expectedRevision: ec.revision, next: 'continue', message: '临时追问' });
  await h.assertIdle();
  ec = h.store.getCase(ec.id, { viewer: 'internal_gather' });
  assert.equal(ec.runs[0].binding.ephemeral, true);
  assert.equal(ec.runs[1].binding.ephemeral, true);
  assert.equal(ec.runs[1].binding.sessionMode, 'ephemeral');
  assert.notEqual(ec.runs[1].binding.threadId, ec.runs[0].binding.threadId);

  // 2c. 非显式重试 salon_blind 若已存在持久运行（salon_blind_prior_exists），须注入 ephemeral: true
  const priorBlindCase = {
    id: 'case-cx-blind-prior',
    template: 'salon',
    projectId: 'proj',
    projectRoot: project.root,
    brief: 'prior blind check',
    config: { workspace: { mode: 'direct' } },
    members: [{ id: 'g1', workerId: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', purpose: 'research', access: 'read' }],
    posts: [{ id: 1, kind: 'control', payload: { action: 'start', intent: { members: [{ id: 'g1' }] } } }],
    runs: [{
      id: 'run-prior-1',
      caseId: 'case-cx-blind-prior',
      memberId: 'g1',
      adapter: 'codex-gpt',
      status: 'completed',
      releasedAt: 1000,
      createdAt: 100,
      binding: { sessionMode: 'persistent', threadId: 'thr-prior-1', turnId: 'turn-prior-1' },
      input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } },
    }],
  };
  const blindPriorSpec = dispatcher.prepareRunSpec({
    caseRecord: priorBlindCase,
    member: priorBlindCase.members[0],
    run: {
      id: 'run-blind-rerun',
      caseId: priorBlindCase.id,
      segment: 1,
      memberId: 'g1',
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      execution: { model: 'gpt-5.4', thoughtLevel: 'high', mode: 'auto' },
      input: { phase: 'salon_blind', turnContext: { stage: 'salon_blind' } },
    },
    triggerPost: { id: 2, kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } },
    workspaceInfo: { mode: 'direct', workspaceId: null, workspace: { effectiveIsolation: 'direct', ...workspace }, workspaceAttach: null },
    driverEffectiveCaps: { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false },
  });
  assert.equal(blindPriorSpec.sessionPlan.mode, 'ephemeral');
  assert.equal(blindPriorSpec.sessionPlan.reason, 'salon_blind_prior_exists');
  assert.equal(blindPriorSpec.spec.input.ephemeral, true);
  assert.equal(blindPriorSpec.spec.input.threadId, undefined);
});

test('3. 建案 config.threadId 不覆盖 prior_blocked 冷启与显式 run.input.threadId', async (t) => {
  const threads = new Map([['thr-cfg-T', { turns: [] }]]);
  let tidSeq = 0;
  let turnSeq = 0;
  let injectExternalTurn = false;
  const rpcLog = [];

  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    return createCodexRpcMock({
      initialize: {},
      'project/list': { data: [] },
      'thread/name/set': {},
      'thread/start': (params) => {
        tidSeq += 1;
        activeTid = `thr-fresh-${tidSeq}`;
        threads.set(activeTid, { turns: [] });
        rpcLog.push({ method: 'thread/start', threadId: activeTid, ephemeral: params.ephemeral });
        return { thread: { id: activeTid, ephemeral: params.ephemeral } };
      },
      'thread/resume': (params) => {
        activeTid = params.threadId;
        rpcLog.push({ method: 'thread/resume', threadId: activeTid });
        if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, status: 'idle' } };
      },
      'thread/read': (params) => {
        rpcLog.push({ method: 'thread/read', threadId: params.threadId, includeTurns: Boolean(params.includeTurns) });
        const rec = threads.get(params.threadId) || { turns: [] };
        if (injectExternalTurn) {
          injectExternalTurn = false;
          rec.turns.push({ id: 'turn-ext-cfg-99', text: '外部插话' });
        }
        return {
          thread: {
            id: params.threadId,
            status: 'idle',
            turns: rec.turns.map((x) => ({
              id: x.id,
              status: 'completed',
              items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }],
            })),
          },
        };
      },
      'turn/start': (params, io) => {
        turnSeq += 1;
        const turnId = `turn-cfg-${turnSeq}`;
        const reply = `reply-${turnId}`;
        threads.get(activeTid).turns.push({ id: turnId, text: reply });
        rpcLog.push({ method: 'turn/start', threadId: activeTid, turnId });
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: [{ id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }],
            },
          });
        });
        return { turn: { id: turnId } };
      },
    });
  });

  const h = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);

  // 3a. 非盲 consult 建案指定 config.threadId = thr-cfg-T
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-cfg-1',
      template: 'consult',
      threadId: 'thr-cfg-T',
      brief: '建案线程冷启回归',
      maxRuns: 8,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
      workspace: { mode: 'direct' },
    },
    project,
    workspace,
  });
  await h.assertIdle();
  let c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.runs[0].status, 'completed');
  assert.equal(c.runs[0].binding.threadId, 'thr-cfg-T');

  // Turn 2：外部插话触发 external_thread_activity
  injectExternalTurn = true;
  await h.resume({ requestId: 'req-cfg-2', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问一' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  assert.equal(c.runs[1].status, 'blocked');
  assert.equal(c.runs[1].reason, 'external_thread_activity');

  // Turn 3：规划器判定 prior_blocked 冷启，绝不得被 config.threadId=thr-cfg-T 覆盖回 thread/resume
  const logBeforeCold = rpcLog.length;
  await h.resume({ requestId: 'req-cfg-3', caseId: c.id, expectedRevision: c.revision, next: 'continue', message: '追问二' });
  await h.assertIdle();
  c = h.store.getCase(c.id, { viewer: 'internal_gather' });
  const coldSlice = rpcLog.slice(logBeforeCold);
  assert.equal(coldSlice.some((x) => x.method === 'thread/resume' && x.threadId === 'thr-cfg-T'), false);
  assert.equal(coldSlice.some((x) => x.method === 'thread/start'), true);
  assert.equal(c.runs[2].status, 'completed');
  assert.notEqual(c.runs[2].binding.threadId, 'thr-cfg-T');
  assert.equal(c.runs[2].binding.contextMode, 'full');
  assert.equal(c.runs[2].binding.sessionResetReason, 'prior_blocked');

  // 3b. config.threadId=thr-cfg-T 与显式 run.input.threadId=thr-explicit-U 并存时不得覆盖 U
  const dispatcher = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    contextBuilder: REAL_CONTEXT_BUILDER,
    instanceId: 'inst-cfg-override',
  });
  const overrideSpec = dispatcher.prepareRunSpec({
    caseRecord: c,
    member: c.members[0],
    run: {
      id: 'run-cfg-u',
      caseId: c.id,
      segment: c.segment,
      memberId: c.members[0].id,
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      execution: c.runs[2].execution,
      input: { phase: 'consult', turnContext: { stage: 'consult' }, threadId: 'thr-explicit-U' },
    },
    triggerPost: null,
    workspaceInfo: { mode: 'direct', workspaceId: null, workspace: { effectiveIsolation: 'direct', ...workspace }, workspaceAttach: null },
    driverEffectiveCaps: { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false },
  });
  assert.equal(overrideSpec.spec.input.threadId, 'thr-explicit-U');
  assert.equal(overrideSpec.spec.expectedLastTurnId, undefined);
  assert.equal(overrideSpec.spec.sessionMeta.sessionResetReason, 'explicit_thread_override');
});

test('4. 自动续聊绑前持久化 pendingThreadId 与 sessionMode：跨案闭案互斥与 release 后不跳过 unknown', async (t) => {
  const threads = new Map();
  let tidSeq = 0;
  let turnSeq = 0;
  let hangOnNextResume = false;
  let releaseHungResume = null;
  let hungResumeEntered = null;

  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    return createCodexRpcMock({
      initialize: {},
      'project/list': { data: [] },
      'thread/name/set': {},
      'thread/start': (params) => {
        tidSeq += 1;
        activeTid = `thr-pend-${tidSeq}`;
        threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, ephemeral: params.ephemeral } };
      },
      'thread/resume': async (params) => {
        activeTid = params.threadId;
        if (hangOnNextResume) {
          hangOnNextResume = false;
          if (hungResumeEntered) hungResumeEntered();
          await new Promise((resolve) => { releaseHungResume = resolve; });
        }
        if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] });
        return { thread: { id: activeTid, status: 'idle' } };
      },
      'thread/read': (params) => {
        const rec = threads.get(params.threadId) || { turns: [] };
        return {
          thread: {
            id: params.threadId,
            status: 'idle',
            turns: rec.turns.map((x) => ({
              id: x.id,
              status: 'completed',
              items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }],
            })),
          },
        };
      },
      'turn/start': (params, io) => {
        turnSeq += 1;
        const turnId = `turn-pend-${turnSeq}`;
        const reply = `reply-${turnId}`;
        threads.get(activeTid).turns.push({ id: turnId, text: reply });
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: [{ id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }],
            },
          });
        });
        return { turn: { id: turnId } };
      },
    });
  });

  // 4a. 闭案后，未释放 unknown/handle_lost 自动续聊仍阻断另一委托抢占目标线程 T
  const hA = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER });
  const projA = makeDirectProject(hA.rootDir);
  const startedA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-pend-a1',
      template: 'consult',
      ephemeral: false,
      brief: '绑前重启互斥测试 A',
      maxRuns: 8,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'team:main' }],
      workspace: { mode: 'direct' },
    },
    project: projA.project,
    workspace: projA.workspace,
  });
  await hA.assertIdle();
  let cA = hA.store.getCase(startedA.receipt.caseId, { viewer: 'internal_gather' });
  const targetTid = cA.runs[0].binding.threadId;
  assert.equal(cA.runs[0].sessionKey, 'team:main');

  hA.clock.advance(10);
  hangOnNextResume = true;
  const enteredA = new Promise((resolve) => { hungResumeEntered = resolve; });
  await hA.resume({ requestId: 'req-pend-a2', caseId: cA.id, expectedRevision: cA.revision, next: 'continue', message: '绑前中断' });
  await enteredA;

  // 模拟 Sidecar 重启：run2 在 bound 前落为未释放 unknown/handle_lost
  cA = hA.store.getCase(cA.id, { viewer: 'internal_gather' });
  const runA2 = cA.runs.find((r) => r.status !== 'completed');
  assert.equal(runA2.binding.sessionMode, 'persistent');
  assert.equal(runA2.binding.pendingThreadId, targetTid);
  assert.equal(runA2.binding.threadId, undefined);
  assert.equal(runA2.sessionKey, 'team:main');
  hA.store.settleRun({
    runId: runA2.id,
    instanceId: runA2.instanceId,
    status: 'unknown',
    reason: 'handle_lost',
    releaseWrite: false,
    releaseSession: false,
  });
  await hA.controlCase({
    input: {
      action: 'close',
      requestId: 'req-pend-a-close',
      caseId: cA.id,
      expectedRevision: cA.revision,
      summary: 'close_with_unreleased_unknown',
    },
  });
  if (releaseHungResume) releaseHungResume();
  await hA.assertIdle();

  // 另一委托尝试抢占同一线程 targetTid（不带 team:main），必须返回 BUSY
  await assert.rejects(
    () => hA.startCase({
      input: {
        action: 'start',
        requestId: 'req-pend-steal',
        template: 'single',
        threadId: targetTid,
        brief: '尝试抢占未释放线程',
        maxRuns: 1,
        members: [{ id: 'g2', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }],
        workspace: { mode: 'direct' },
      },
      project: projA.project,
      workspace: projA.workspace,
    }),
    (err) => err?.code === 'BUSY' && err?.details?.reason === 'session_key_busy',
  );

  // 4b. 模拟真实重启（store.recover）：显式 release 未释放 unknown 后继续原案，严禁跳过该 unknown 并恢复第一轮发送 delta
  const hB1 = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER, instanceId: 'inst-b-1' });
  const projB = makeDirectProject(hB1.rootDir);
  const startedB = await hB1.startCase({
    input: {
      action: 'start',
      requestId: 'req-pend-b1',
      template: 'consult',
      ephemeral: false,
      brief: '显式 release 后不跳过 unknown',
      maxRuns: 8,
      members: [{ id: 'g1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'team:rel' }],
      workspace: { mode: 'direct' },
    },
    project: projB.project,
    workspace: projB.workspace,
  });
  await hB1.assertIdle();
  let cB = hB1.store.getCase(startedB.receipt.caseId, { viewer: 'internal_gather' });
  const runB1 = cB.runs[0];
  const tidB1 = runB1.binding.threadId;

  hB1.clock.advance(10);
  hangOnNextResume = true;
  const enteredB = new Promise((resolve) => { hungResumeEntered = resolve; });
  await hB1.resume({ requestId: 'req-pend-b2', caseId: cB.id, expectedRevision: cB.revision, next: 'continue', message: '绑前中断 B' });
  await enteredB;
  cB = hB1.store.getCase(cB.id, { viewer: 'internal_gather' });
  const runB2 = cB.runs.find((r) => r.id !== runB1.id);
  assert.equal(runB2.binding.sessionMode, 'persistent');
  assert.equal(runB2.binding.pendingThreadId, tidB1);
  assert.equal(runB2.binding.threadId, undefined);

  // 真实 recover 模拟 Sidecar 重启（instanceId 切换为 inst-b-2）
  const rec = hB1.store.recover({ instanceId: 'inst-b-2' });
  assert.ok(rec.recoveredRunIds.includes(runB2.id));
  if (releaseHungResume) releaseHungResume();
  await hB1.assertIdle();

  const hB2 = createEngineHarness(t, {
    storeHarness: { ...hB1.storeHarness, instanceId: 'inst-b-2' },
    drivers: [driver],
    contextBuilder: REAL_CONTEXT_BUILDER,
    autoRecover: false,
  });

  // 显式 release runB2 后继续原案
  const freshCB = hB2.store.getCase(cB.id, { viewer: 'internal_gather' });
  await hB2.controlCase({
    input: {
      action: 'release',
      requestId: 'req-pend-b-rel',
      caseId: cB.id,
      runId: runB2.id,
      expectedRevision: freshCB.revision,
      confirmedStopped: true,
      note: 'confirm_stopped',
    },
  });
  await hB2.assertIdle();
  cB = hB2.store.getCase(cB.id, { viewer: 'internal_gather' });
  assert.notEqual(cB.runs.find((r) => r.id === runB2.id).releasedAt, null);

  hB2.clock.advance(10);
  await hB2.resume({ requestId: 'req-pend-b3', caseId: cB.id, expectedRevision: cB.revision, next: 'continue', message: '释放后续聊' });
  await hB2.assertIdle();
  cB = hB2.store.getCase(cB.id, { viewer: 'internal_gather' });
  const runB3 = cB.runs.find((r) => r.id !== runB1.id && r.id !== runB2.id);
  assert.equal(runB3.status, 'completed');
  assert.notEqual(runB3.binding.threadId, tidB1);
  assert.equal(runB3.binding.contextMode, 'full');
  assert.equal(runB3.binding.sessionResetReason, 'prior_unknown');
  assert.equal(runB3.binding.pendingThreadId, undefined);
});

test('5. salon blind_parallel + config.threadId 被他案占用时，公开轮仍按各自 blind 线程续聊收敛（含显式锁与无显式锁）', async (t) => {
  const threads = new Map([['thr-occ-T', { turns: [] }]]);
  let tidSeq = 0; let turnSeq = 0;
  const driver = wrapRealCodexDriver(() => {
    let activeTid = null;
    return createCodexRpcMock({
      initialize: {}, 'project/list': { data: [] }, 'thread/name/set': {},
      'thread/start': (p) => { tidSeq += 1; activeTid = `thr-s5-${tidSeq}`; threads.set(activeTid, { turns: [] }); return { thread: { id: activeTid, ephemeral: p.ephemeral } }; },
      'thread/resume': (p) => { activeTid = p.threadId; if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] }); return { thread: { id: activeTid, status: 'idle' } }; },
      'thread/read': (p) => ({ thread: { id: p.threadId, status: 'idle', turns: (threads.get(p.threadId)?.turns || []).map((x) => ({ id: x.id, status: 'completed', items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }] })) } }),
      'turn/start': (p, io) => {
        turnSeq += 1; const turnId = `turn-s5-${turnSeq}`;
        const reply = p.input.map((b) => b.text || '').join('\n').includes('独立盲写回合') ? 'blind opinion' : 'converged\n```ovsr-action\n{"action":"complete"}\n```';
        threads.get(activeTid).turns.push({ id: turnId, text: reply });
        queueMicrotask(() => io.emit('turn/completed', { turnId, turn: { id: turnId, status: 'completed', items: [{ id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: reply }] } }));
        return { turn: { id: turnId } };
      },
    });
  });

  const h = createEngineHarness(t, { drivers: [driver], contextBuilder: REAL_CONTEXT_BUILDER });
  const { project, workspace } = makeDirectProject(h.rootDir);
  await h.startCase({
    input: { action: 'start', requestId: 'req-s5-a', template: 'single', threadId: 'thr-occ-T', brief: 'occupy T', maxRuns: 1, members: [{ id: 'a1', workerId: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' }], workspace: { mode: 'direct' } },
    project, workspace,
  });
  await h.assertIdle();

  for (const variant of [{ tag: 'no-key', keys: [null, null] }, { tag: 'with-key', keys: ['team:s5-g1', 'team:s5-g2'] }]) {
    const started = await h.startCase({
      input: {
        action: 'start', requestId: `req-s5-b-${variant.tag}`, template: 'salon',
        startMode: 'blind_parallel', threadId: 'thr-occ-T', brief: 'salon blind resume', maxRuns: 8,
        members: ['g1', 'g2'].map((id, i) => ({ id, workerId: 'gpt-expert', role: 'peer', purpose: 'research', access: 'read', ...(variant.keys[i] ? { sessionKey: variant.keys[i] } : {}) })),
        workspace: { mode: 'direct' },
      },
      project, workspace,
    });
    await h.assertIdle();
    const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(c.exit?.reason, 'salon_converged', `${variant.tag} 应正常收敛`);
    const blindRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_blind');
    const turnRuns = c.runs.filter((r) => (r.input?.turnContext?.stage ?? r.input?.phase) === 'salon_turn');
    assert.equal(blindRuns.length, 2); assert.equal(turnRuns.length, 2);
    for (const [idx, mid] of ['g1', 'g2'].entries()) {
      const br = blindRuns.find((r) => r.memberId === mid);
      const tr = turnRuns.find((r) => r.memberId === mid);
      assert.notEqual(br.binding.threadId, 'thr-occ-T');
      assert.equal(tr.binding.threadId, br.binding.threadId);
      assert.equal(tr.binding.resumedFromRunId, br.id);
      assert.equal(tr.sessionKey, variant.keys[idx] || `codex-thread:${br.binding.threadId}`);
    }
  }
});
