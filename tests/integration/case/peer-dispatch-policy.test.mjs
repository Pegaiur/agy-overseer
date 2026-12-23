// 轮内 MCP 注入策略、标题透传、extraMessage、inlinePeerActive 与快照覆盖集成测试（零真实 Git/stdio、零静态能力覆写）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { buildInlinePeerMcpServers, createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { createPeerAskCoordinator, isInlinePeerEnabledForMember } from '../../../src/sidecar/peer.mjs';
import { rejectsContractError, throwsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('issueToken 生成 48 位安全 hex 令牌且绝不以 -- 开头', () => {
  const coord = createPeerAskCoordinator({
    store: {},
    dispatcher: {},
    getInstanceId: () => 'inst-hex',
    launchPeerRun: () => {},
    stopPeerRun: () => {},
  });
  for (let i = 0; i < 20; i += 1) {
    const tok = coord.issueToken(`run-hex-${i}`);
    assert.match(tok, /^[0-9a-f]{48}$/);
    assert.equal(tok.startsWith('--'), false);
  }
});

test('buildInlinePeerMcpServers 使用等号参数并遵守 canAsk 与深度 1 门禁', () => {
  const baseArgs = {
    caseRecord: { config: { peerMode: 'inline' } },
    member: { id: 'm1', canAsk: ['m2'] },
    workerPreset: { inlinePeer: true },
    runId: 'run-eq-1',
    driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
    peerServerConfig: { command: process.execPath, args: ['run-mcp.mjs'], port: 43210, instanceId: 'inst-eq' },
    peerToken: 'abcdef0123456789',
  };
  const injected = buildInlinePeerMcpServers(baseArgs);
  assert.equal(injected.length, 1);
  assert.deepEqual(injected[0].args, [
    'run-mcp.mjs',
    '--mode=peer',
    '--peer-port=43210',
    '--peer-instance-id=inst-eq',
    '--peer-run-id=run-eq-1',
    '--peer-token=abcdef0123456789',
  ]);
  assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, member: { id: 'm1', canAsk: [] } }), []);
  assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, member: { id: 'm1' } }), []);
  assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, run: { input: { phase: 'ask_reply' } } }), []);
  assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, triggerPost: { kind: 'ask', payload: { peerDepth: 1 } } }), []);
  assert.deepEqual(buildInlinePeerMcpServers({ ...baseArgs, peerDepth: 1 }), []);
});

test('single 与多成员 title 透传截断至 120 字符，且 ask_reply 不签发 peerToken', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-title-');
  const workersInline = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-inline', label: 'Inline AGY', adapter: 'agy-acp', inlinePeer: true }],
    }),
    { source: 'file' },
  );
  const recordedSpecs = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersInline,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `reply:${spec.memberId}` });
        },
      }),
    ],
  });

  // single 标题直接透传，canAsk 为空时不注入 ovsr-peer
  const singleTitle = '单发标题透传测试';
  const sStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-ba-single',
      template: 'single',
      title: singleTitle,
      brief: 'single title test',
      projectPath: projectDir,
      peerMode: 'inline',
      members: [{ id: 'solo', profile: 'custom-inline', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const singleSpec = recordedSpecs.find((s) => s.caseId === sStart.receipt.caseId);
  assert.ok(singleSpec);
  assert.equal(singleSpec.input.title, singleTitle);
  assert.equal(singleSpec.mcpServers, undefined, 'canAsk 为空时不得注入 ovsr-peer');

  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-test-1',
    runsDir: h.storeHarness.runsDir,
    workersState: workersInline,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
  });
  const nearMaxTitle = '甲'.repeat(118);
  const truncPrepared = disp.prepareRunSpec({
    caseRecord: {
      id: 'case-trunc',
      template: 'consult',
      title: nearMaxTitle,
      brief: 'brief',
      projectId: 'p1',
      projectRoot: projectDir,
      config: { peerMode: 'end_turn', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    },
    run: { id: 'r-trunc', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'consult' } },
    member: { id: 'arch', alias: '架构评审专家', workerId: 'worker' },
    triggerPost: { kind: 'solicit', payload: {} },
    workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
  });
  assert.equal(truncPrepared.spec.input.title.length, 120);
  assert.equal(truncPrepared.spec.input.title, `${nearMaxTitle} · 架构评审专家`.slice(0, 120).trim());

  let tokenIssued = 0;
  const askReplyPrepared = disp.prepareRunSpec({
    caseRecord: {
      id: 'case-tok',
      template: 'consult',
      title: '令牌门禁',
      brief: 'brief',
      projectId: 'p1',
      projectRoot: projectDir,
      config: { peerMode: 'inline', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    },
    run: { id: 'r-ask', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'ask_reply', peerDepth: 1 } },
    member: { id: 'm1', alias: 'A', workerId: 'custom-inline', canAsk: ['m2'] },
    triggerPost: { kind: 'ask', payload: { peerDepth: 1, question: 'q' } },
    workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
    issuePeerToken: () => { tokenIssued += 1; return 'tok-should-not-issue'; },
  });
  assert.equal(tokenIssued, 0, 'ask_reply 不得签发 peerToken');
  assert.deepEqual(askReplyPrepared.mcpServers, []);
});

test('consult resume(continue/review, message) 与 salon 盲写触发帖 message 均注入 rawPrompt', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-msg-');
  const recordedSpecs = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `reply:${spec.memberId}` });
        },
      }),
    ],
  });

  const cStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-ba-consult',
      template: 'consult',
      title: '架构会诊',
      brief: '评估方案 A/B',
      projectPath: projectDir,
      maxRuns: 6,
      members: [
        { id: 'arch', alias: '架构师', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'sec', alias: '安全专家', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const initArchSpec = recordedSpecs.find((s) => s.caseId === cStart.receipt.caseId && s.memberId === 'arch');
  assert.equal(initArchSpec.input.title, '架构会诊 · 架构师');

  const afterInit = h.store.getCase(cStart.receipt.caseId);
  await h.resume({
    requestId: 'req-ba-consult-cont',
    caseId: cStart.receipt.caseId,
    expectedRevision: afterInit.revision,
    next: 'continue',
    targetMembers: ['arch'],
    message: 'MSG_CONTINUE_CONSULT_ALPHA',
  });
  await h.assertIdle();
  const contSpec = recordedSpecs.filter((s) => s.caseId === cStart.receipt.caseId && s.memberId === 'arch').at(-1);
  assert.ok(contSpec.rawPrompt.includes('MSG_CONTINUE_CONSULT_ALPHA'), 'consult resume(continue, message) 必须注入 rawPrompt');

  const afterCont = h.store.getCase(cStart.receipt.caseId);
  await h.resume({
    requestId: 'req-ba-consult-rev',
    caseId: cStart.receipt.caseId,
    expectedRevision: afterCont.revision,
    next: 'review',
    message: 'MSG_BLIND_REVIEW_BETA',
  });
  await h.assertIdle();
  const revSpecs = recordedSpecs.slice(-2);
  assert.ok(revSpecs.every((s) => s.rawPrompt.includes('MSG_BLIND_REVIEW_BETA')), 'resume(review, message) 必须注入 rawPrompt');

  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-test-1',
    runsDir: h.storeHarness.runsDir,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
  });
  const salonBlindPrepared = disp.prepareRunSpec({
    caseRecord: {
      id: 'case-sal',
      template: 'salon',
      title: '研讨',
      brief: '讨论权衡',
      projectId: 'p1',
      projectRoot: projectDir,
      config: { peerMode: 'end_turn', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    },
    run: { id: 'r-sal-blind', segment: 1, adapter: 'agy-acp', purpose: 'research', access: 'read', input: { phase: 'salon_blind' } },
    member: { id: 's1', alias: '席位一', workerId: 'worker' },
    triggerPost: { kind: 'solicit', payload: { independentReview: true, message: 'MSG_SALON_BLIND_GAMMA' } },
    workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
  });
  assert.ok(salonBlindPrepared.spec.rawPrompt.includes('MSG_SALON_BLIND_GAMMA'), 'salon 盲写触发帖 message 必须注入 rawPrompt');
});

test('预设 inlinePeer=false 不可被成员绕过，缺失 custom-* 预设拒 INVALID_INPUT', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-preset-');
  const workersV2 = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      slots: { worker: { inlinePeer: true } },
      presets: [{ id: 'custom-no-inline', adapter: 'agy-acp', inlinePeer: false }],
    }),
    { source: 'file' },
  );
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersV2,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
  });

  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-p21-missing-preset',
        template: 'single',
        brief: '缺失自定义预设',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'custom-removed', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  assert.deepEqual(
    isInlinePeerEnabledForMember({
      caseRecord: { config: { peerMode: 'inline' } },
      member: { id: 'm1', inlinePeer: true, canAsk: ['m2'] },
      workerPreset: { inlinePeer: false },
      driverCaps: { inlinePeer: true, stop: 'process' },
    }),
    { enabled: false, reason: 'inline_peer_disabled' },
  );

  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    workersState: workersV2,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    instanceId: 'inst-test-1',
  });
  const noInlineRes = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-p21-no-bypass',
      template: 'single',
      peerMode: 'inline',
      brief: '禁止成员绕过预设',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'custom-no-inline', inlinePeer: true, purpose: 'research', access: 'read' }],
    },
    instanceId: 'inst-test-1',
  });
  const builtSpec = disp.prepareRunSpec({
    caseRecord: noInlineRes.case,
    run: noInlineRes.runs[0],
    member: noInlineRes.case.members[0],
    triggerPost: noInlineRes.case.posts[0],
    driverEffectiveCaps: { stop: 'process', inlinePeer: true },
    peerToken: 'tok-test',
  });
  assert.equal(builtSpec.mcpServers.length, 0, '预设 inlinePeer=false 时严禁注入 ovsr-peer');
});

test('混编 codex-gpt 不阻断默认 inlinePeer，member.inlinePeer=false 禁连且真实落盘 inlinePeerActive', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-mixed-');
  const defaultWorkers = buildEffectiveWorkerRegistry(null, { source: 'default' });
  const recordedSpecs = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: defaultWorkers,
    peerServerConfig: { command: process.execPath, args: ['run-mcp.mjs'], port: 49999, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `reply:${spec.memberId}` });
        },
      }),
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          recordedSpecs.push(spec);
          await ctx.beforeSend({ threadId: `t-${spec.runId}` });
          finish({ status: 'completed', reportText: `gpt:${spec.memberId}` });
        },
      }),
    ],
  });

  // 1) 混编 codex-gpt（真实 stop: 'external', inlinePeer: false）不阻断启动并回落回合末 ovsr-action
  const mixStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-mixed-gpt',
      template: 'consult',
      brief: '混编 AGY 与 GPT',
      projectPath: projectDir,
      members: [
        { id: 'agy', alias: 'AGY 席', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['gpt'] },
        { id: 'gpt', alias: 'GPT 席', profile: 'gpt-expert', purpose: 'research', access: 'read', canAsk: ['agy'] },
      ],
    },
  });
  await h.assertIdle();
  const mixAgySpec = recordedSpecs.find((s) => s.caseId === mixStart.receipt.caseId && s.memberId === 'agy');
  const mixGptSpec = recordedSpecs.find((s) => s.caseId === mixStart.receipt.caseId && s.memberId === 'gpt');
  assert.equal(mixAgySpec.mcpServers?.length, 1);
  assert.equal(mixGptSpec.mcpServers, undefined, 'codex-gpt 不支持 inlinePeer 时应静默不注入 ovsr-peer');
  assert.ok(mixGptSpec.rawPrompt.includes('[成员身份] 你是成员 gpt（GPT 席）'));
  assert.ok(mixGptSpec.rawPrompt.includes('{"action":"ask_peer","to":["agy"],"question":"..."}'));

  const mixCase = h.store.getCase(mixStart.receipt.caseId, { viewer: 'internal_gather' });
  const mixAgyRun = mixCase.runs.find((r) => r.memberId === 'agy');
  const mixGptRun = mixCase.runs.find((r) => r.memberId === 'gpt');
  assert.equal(mixAgyRun.execution.inlinePeer, true);
  assert.equal(mixAgyRun.execution.inlinePeerActive, true);
  assert.equal(mixGptRun.execution.inlinePeerActive, false);

  // 2) member.inlinePeer: false 明确禁用（不注入 MCP + handlePeerAsk 拒绝）
  const offStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-member-off',
      template: 'consult',
      brief: '成员级禁用测试',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const offSpec = recordedSpecs.find((s) => s.caseId === offStart.receipt.caseId && s.memberId === 'm1');
  assert.equal(offSpec.mcpServers, undefined, 'member.inlinePeer=false 严禁注入 ovsr-peer');
  assert.ok(offSpec.rawPrompt.includes('{"action":"ask_peer","to":["m2"],"question":"..."}'));

  const offCoord = createPeerAskCoordinator({
    store: h.store,
    dispatcher: createCaseDispatcher({
      store: h.store,
      driverRegistry: h.driverRegistry,
      workersState: defaultWorkers,
      instanceId: 'inst-test-1',
    }),
    getInstanceId: () => 'inst-test-1',
    launchPeerRun: () => {},
    stopPeerRun: () => {},
  });
  const offRunCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-coord-off',
      template: 'consult',
      brief: 'coord member off',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
    initialRuns: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp' }],
    instanceId: 'inst-test-1',
  });
  const offAskRes = await offCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: offRunCase.runs[0].id,
    peerToken: offCoord.issueToken(offRunCase.runs[0].id),
    to: 'm2',
    question: 'should be disabled',
  });
  assert.equal(offAskRes.ok, false);
  assert.equal(offAskRes.error.code, 'INLINE_PEER_UNSUPPORTED');
  assert.equal(offAskRes.error.reason, 'member_inline_peer_disabled');

  // 3) peerMode=end_turn 与 canAsk=[] 均落盘 inlinePeerActive=false，保留预设快照 inlinePeer=true
  const etStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-endturn-active',
      template: 'consult',
      peerMode: 'end_turn',
      brief: 'end_turn 不应置 inlinePeerActive=true',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const etCase = h.store.getCase(etStart.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(etCase.runs.find((r) => r.memberId === 'm1').execution.inlinePeer, true);
  assert.equal(etCase.runs.find((r) => r.memberId === 'm1').execution.inlinePeerActive, false);
  assert.equal(etCase.runs.find((r) => r.memberId === 'm2').execution.inlinePeerActive, false);
});

test('buildSnapshotForMember 显式覆盖 agy-acp：worker 合法回落且落库不崩，gpt-expert 显式拒错', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-snap-');
  const hermesReboundState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 3,
      slots: {
        worker: { adapter: 'hermes-acp' },
        'gpt-expert': { adapter: 'hermes-acp' },
      },
    }),
    { source: 'file' },
  );
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: hermesReboundState,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'agy ok' });
        },
      }),
      createFakeDriver({ id: 'hermes-acp' }),
    ],
  });

  const dispatcher = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-test-1',
    workersState: hermesReboundState,
  });

  const workerSnap = dispatcher.buildSnapshotForMember({ id: 'm-w', workerId: 'worker', adapter: 'agy-acp', alias: 'm-w' });
  assert.equal(workerSnap.adapter, 'agy-acp');
  assert.equal(workerSnap.model, 'gemini-helium');
  assert.equal(workerSnap.thoughtLevel, 'high');
  assert.equal(workerSnap.mode, 'auto');

  const n2Start = await h.startCase({
    workersState: hermesReboundState,
    input: {
      action: 'start',
      requestId: 'n2-override-worker',
      template: 'single',
      brief: '显式覆盖 agy-acp 落库校验',
      projectPath: projectDir,
      members: [{ id: 'm-w', profile: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const n2Case = h.store.getCase(n2Start.receipt.caseId);
  assert.equal(n2Case.runs[0].execution.model, 'gemini-helium');
  assert.equal(n2Case.runs[0].execution.thoughtLevel, 'high');

  throwsContractError(
    () => dispatcher.buildSnapshotForMember({ id: 'm-g', workerId: 'gpt-expert', adapter: 'agy-acp', alias: 'm-g' }),
    ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => dispatcher.buildSnapshotForMember({ id: 'm-g', workerId: 'gpt-expert', adapter: 'agy-acp', alias: 'm-g' }),
    (err) => err?.details?.reason === 'agy_snapshot_model_missing',
  );
});

test('TD-P1-8 & TD-P2-3：测试 harness 默认接入生产上下文装配器；首轮普通/盲审委托仅注入单份完整委托简报', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-pol-brief-dedup-');
  const seenPrompts = [];
  const UNIQUE_BRIEF = 'UNIQUE_LONG_BRIEF_TOKEN_BATCH3A_9876543210';

  // 1) 不显式传 contextBuilder：验证 createEngineHarness 默认接入真实 prepareCaseContext（可读磁盘 reportPath）
  const h = createEngineHarness(t, {
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seenPrompts.push({
            caseId: spec.caseId,
            memberId: spec.memberId,
            phase: spec.input?.phase ?? null,
            rawPrompt: spec.rawPrompt,
            caseContext: spec.caseContext,
          });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `答卷来自 ${spec.memberId}` });
        },
      }),
    ],
  });

  // 1a. 多成员非盲 consult 首轮：rawPrompt 仅出现 1 次完整 brief（在 [委托简报] 中，任务段不重复拼接）
  const consultStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-brief-consult-1',
      template: 'consult',
      brief: UNIQUE_BRIEF,
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'm1', profile: 'worker', role: 'advisor', purpose: 'research', access: 'read' },
        { id: 'm2', profile: 'worker', role: 'advisor', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const consultPrompts = seenPrompts.filter((p) => p.caseId === consultStart.receipt.caseId);
  assert.equal(consultPrompts.length, 2);
  for (const item of consultPrompts) {
    const occurrences = item.rawPrompt.split(UNIQUE_BRIEF).length - 1;
    assert.equal(occurrences, 1, `多成员 consult 首轮 rawPrompt 只能包含 1 份完整 brief，实际 ${occurrences} 份`);
    assert.equal(item.rawPrompt.includes('[委托简报]'), true);
    assert.equal(item.rawPrompt.includes('委托目标：'), false);
  }

  // 1b. single 首轮同样仅含 1 份完整 brief
  const singleStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-brief-single-1',
      template: 'single',
      brief: UNIQUE_BRIEF,
      projectPath: projectDir,
      maxRuns: 2,
      members: [{ id: 's1', profile: 'worker', role: 'advisor', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const singlePrompt = seenPrompts.find((p) => p.caseId === singleStart.receipt.caseId);
  assert.equal(singlePrompt.rawPrompt.split(UNIQUE_BRIEF).length - 1, 1, 'single 首轮 rawPrompt 只能包含 1 份完整 brief');

  // 1c. 盲审 consult 与 salon 盲写首轮同样仅含 1 份完整 brief
  const blindSalon = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-brief-salon-blind',
      template: 'salon',
      startMode: 'blind_parallel',
      brief: UNIQUE_BRIEF,
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'p1', profile: 'worker', role: 'peer', purpose: 'research', access: 'read' },
        { id: 'p2', profile: 'worker', role: 'peer', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const blindSalonPrompts = seenPrompts.filter((p) => p.caseId === blindSalon.receipt.caseId && p.phase === 'salon_blind');
  assert.equal(blindSalonPrompts.length, 2);
  for (const item of blindSalonPrompts) {
    assert.equal(item.rawPrompt.split(UNIQUE_BRIEF).length - 1, 1, 'salon 盲写首轮只能包含 1 份完整 brief');
  }

  // 2) 验证默认真实装配器确实从 runsDir 磁盘读取 reportPath（非假装配器忽略 reportPath），且支持显式 contextBuilder 覆写
  const customCalls = [];
  const hCustom = createEngineHarness(t, {
    contextBuilder: {
      prepareCaseContext: (args) => {
        customCalls.push(args);
        return { ok: true, mode: 'case', sections: [], sourceEvidence: [], gaps: [], incomplete: false, deliveredReplyPostIds: [] };
      },
      wrapSourceContextSections: () => '',
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seenPrompts.push({ caseId: spec.caseId, memberId: spec.memberId, rawPrompt: spec.rawPrompt });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'custom ok' });
        },
      }),
    ],
  });
  const customStart = await hCustom.startCase({
    input: {
      action: 'start',
      requestId: 'req-custom-cb',
      template: 'single',
      brief: UNIQUE_BRIEF,
      projectPath: projectDir,
      members: [{ id: 'c1', profile: 'worker', role: 'advisor', purpose: 'research', access: 'read' }],
    },
  });
  await hCustom.assertIdle();
  assert.equal(customCalls.length, 1, '显式传入 contextBuilder 覆写必须生效');
  const customPrompt = seenPrompts.find((p) => p.caseId === customStart.receipt.caseId);
  assert.equal(customPrompt.rawPrompt.includes(UNIQUE_BRIEF), true, '当上下文段为空时任务段须保留 brief 兜底');
});
