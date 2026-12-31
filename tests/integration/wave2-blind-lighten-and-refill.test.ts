// tests/integration/wave2-blind-lighten-and-refill.test.ts — Wave 2 核心验收回归（B1–B7 全闭环）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  compileCasePlan,
  computeProtocolSuggestedActions,
  resolveStepPlan,
  type V6RoomConfig,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import {
  DriverRegistry,
  createFakeDriver,
  resolveSourceRunContext,
  type FakeRunController,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  buildMultiMemberPromptBundle,
  handleOpenScene,
  planMemberSessionReuse,
  resolveSourceRunFromStore,
} from '@ovsr/sidecar';
import { buildReserveInputForV6StepPlan } from '../../packages/sidecar/src/case-step-reserve.ts';
import { buildReviewSolicitReservation } from '../../packages/sidecar/src/case-advance-helpers.ts';
import { reconstructPlanFromV6Room } from '@ovsr/protocol';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string): WorkspaceProbeResult {
  return {
    cwd: dir,
    checkoutRoot: dir,
    checkoutKey: `dir:${dir.toLowerCase()}`,
    repoKey: `dir:${dir.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

function makeSignals(dir: string) {
  const sigDir = path.join(dir, 'signals');
  fs.mkdirSync(sigDir, { recursive: true });
  return createSignalsStore(sigDir);
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timeout');
}

function makeServiceEnv(prefix: string, driver: ReturnType<typeof createFakeDriver>) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  return {
    dir,
    repoDir,
    runsDir,
    registry: new DriverRegistry().registerAdapter(driver),
    signals: makeSignals(dir),
  };
}

test('Wave2-B1：跨案 sourceRunId（default/changes）与同案数字 refs/交付对未广播盲卷 0 泄漏（含已闭案旧卷）', async () => {
  const dir = makeTempDir('ovsr-w2-b1-');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const blindStarted = store.startMultiMemberCase({
      requestId: 'w2-b1-blind',
      instanceId: 'sc-1',
      projectId: 'proj-w2',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'blind case',
        independentReview: true,
        members: [
          { id: 'r1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'r2', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    });
    const [r1, r2] = blindStarted.runIds as [string, string];
    const r1Dir = path.join(runsDir, r1);
    fs.mkdirSync(r1Dir, { recursive: true });
    const secretPath = path.join(r1Dir, 'report.md');
    fs.writeFileSync(secretPath, 'SECRET_BLIND_WORKER_REPORT_B1', 'utf8');

    const settledR1 = store.settleRunAndAdvanceWithSavepoint({
      runId: r1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: secretPath, reportPreview: 'SECRET_B1' },
      reply: { refPostId: blindStarted.solicitPostId!, payload: { text: 'SECRET_B1_REPLY', reportPath: secretPath } },
      delivery: { payload: { summary: 'SECRET_B1_DELIVERY', reportPath: secretPath } },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: r2,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'driver_err',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'partial_failure',
            anchor: { stage: 'consult', solicitPostId: blindStarted.solicitPostId! },
          }),
        },
      }),
    });

    // 闭案后外部轻提示清零，但 Worker 侧跨案 sourceRunId 仍严禁引用未广播盲卷
    store.closeCase({ requestId: 'w2-b1-close', caseId: blindStarted.caseId });
    const closedStatus = store.queryCaseStatus(blindStarted.caseId)!;
    assert.equal(closedStatus.blindReviewPending, false);
    assert.deepEqual(closedStatus.blockingBlind, { blocked: false, state: null, solicitPostId: null });

    const elig = store.checkRunEligibleForWorkerSource(r1);
    assert.equal(elig.eligible, false);
    assert.equal(elig.reason, 'source_blind_unpublished');

    const srcRec = resolveSourceRunFromStore(store, runsDir, r1)!;
    assert.equal(srcRec.hidden, true);
    assert.equal(srcRec.blindPending, true);
    assert.equal(srcRec.visible, false);
    assert.equal(srcRec.reportPath, undefined);
    for (const sourceMode of ['default', 'changes'] as const) {
      const resolved = resolveSourceRunContext({
        sourceRun: srcRec,
        requestedSourceRunId: r1,
        sourceMode,
        targetCheckoutRoot: dir,
        targetCheckoutKey: ws.checkoutKey,
        runsDir,
      });
      assert.equal(resolved.ok, false);
      if (!resolved.ok) assert.equal(resolved.reason, 'source_blind_hidden');
    }

    const fake = createFakeDriver({ id: 'fake' });
    const registry = new DriverRegistry().registerAdapter(fake);
    const engine = new CaseEngine({ instanceId: 'sc-1', store, drivers: registry, signals: makeSignals(dir), runsDir });
    const service = new SidecarService({ engine, store, drivers: registry });
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'w2-b1-cross-start',
            brief: 'try steal blind report',
            projectPath: dir,
            sources: [{ runId: r1 }],
            members: [
              { id: 'x1', role: 'advisor', profile: 'fake', adapter: 'fake' },
              { id: 'x2', role: 'advisor', profile: 'fake', adapter: 'fake' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'blind_review_pending',
    );

    const bundle = buildMultiMemberPromptBundle({
      store,
      caseId: blindStarted.caseId,
      segment: 1,
      runId: r2,
      memberId: 'r2',
      brief: 'check refs',
      runsDir,
      inlinePeerActive: false,
      allowedAskTargets: [],
    });
    assert.equal(bundle.rawPrompt.includes('SECRET_B1_REPLY'), false);
    assert.equal(bundle.rawPrompt.includes('SECRET_BLIND_WORKER_REPORT_B1'), false);

    const vis = store.getBlindVisibilityContext(blindStarted.caseId);
    const replyPost = store.queryCaseDetailAllPosts(blindStarted.caseId, { viewer: 'internal_gather' })!.posts.find((p) => p.kind === 'reply')!;
    assert.equal(store.isPostVisibleToWorker(vis, replyPost.id), false);
    if (settledR1.deliveryPostId) assert.equal(store.isPostVisibleToWorker(vis, settledR1.deliveryPostId), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave2-B7：临时轮（含输入声明 threadId 被盲咨强转临时）全外部出口脱敏 input.threadId 且禁唤起现场/对账', async () => {
  const dir = makeTempDir('ovsr-w2-b7-');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const started = store.startMultiMemberCase({
      requestId: 'w2-b7-start',
      instanceId: 'sc-1',
      projectId: 'proj-b7',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      effectiveEphemeralByMember: { c1: true },
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'ephemeral input threadId strip',
        independentReview: true,
        members: [
          { id: 'c1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr_declared_should_strip' },
          { id: 'c2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const [c1Run, c2Run] = started.runIds as [string, string];

    assert.equal(store.queryRunDetail(c1Run, 'internal_gather')!.input['threadId'], 'thr_declared_should_strip');
    assert.equal('threadId' in store.queryRunDetail(c1Run, 'external')!.input, false);

    const boardC1 = store.listBoard({ limit: 10 }).runs.find((r) => r.runId === c1Run)!;
    assert.equal(boardC1.ephemeral, true);
    assert.equal('threadId' in boardC1.input, false);
    assert.equal('threadId' in boardC1, false);
    assert.equal(boardC1.hasScene, false);
    assert.equal(boardC1.canOpenScene, false);
    assert.equal('threadId' in store.queryBoardRunDetail(c1Run, { viewer: 'external' })!.input, false);

    await assert.rejects(
      () => handleOpenScene({ input: { runId: c1Run }, store }),
      (err: unknown) => err instanceof ContractError && err.reason === 'ephemeral_run_no_scene',
    );
    const nonEphScene = await handleOpenScene({ input: { runId: c2Run }, store, openTarget: () => ({ opened: true }) });
    assert.equal(nonEphScene.scene.opened, true);

    assert.throws(
      () => store.queryReconcileTarget(c1Run, 'external'),
      (err: unknown) => err instanceof ContractError && err.reason === 'reconcile_ephemeral_unsupported',
    );

    // V6 openV6Room(blind: true) starting 期即固化隔离态：省略 ephemeral 与显式 ephemeral:false + threadId 均立刻 isEphemeral===true 且外部不漏 threadId；相邻非盲持久席保留持久态
    const v6BlindStart = store.openV6Room({
      requestId: 'w2-b7-v6-open-blind',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: null,
      blind: true,
      brief: 'V6 blind starting state ephemeral',
      members: [
        { id: 'c_omit', role: 'advisor', adapter: 'codex-gpt' },
        { id: 'c_false', role: 'advisor', adapter: 'codex-gpt', ephemeral: false, threadId: 'thr_v6_blind_should_strip' },
        { id: 'a_non_codex', role: 'advisor', adapter: 'agy-acp' },
      ],
    });
    const [v6OmitRun, v6FalseRun, v6AgyRun] = v6BlindStart.runIds as [string, string, string];
    for (const rid of [v6OmitRun, v6FalseRun]) {
      const intDetail = store.queryRunDetail(rid, 'internal_gather')!;
      assert.equal(intDetail.status, 'starting');
      assert.equal(intDetail.input['ephemeral'], true);
      assert.equal(intDetail.binding['sessionMode'], 'ephemeral');
      assert.equal(intDetail.binding['ephemeralReason'], 'forced_independent_consult');
      assert.equal(intDetail.binding['isolatedBlind'], true);
      assert.equal(intDetail.sessionKey, null);

      const extDetail = store.queryRunDetail(rid, 'external')!;
      assert.equal('threadId' in extDetail.input, false);
      assert.equal('isolatedBlind' in extDetail.binding, false);
      const boardItem = store.listBoard({ limit: 20 }).runs.find((r) => r.runId === rid)!;
      assert.equal(boardItem.ephemeral, true);
      assert.equal('threadId' in boardItem.input, false);
      assert.equal(boardItem.threadId, undefined);
      assert.equal(boardItem.hasScene, false);
      assert.equal(boardItem.canOpenScene, false);
    }
    assert.equal(
      store.queryRunDetail(v6FalseRun, 'internal_gather')!.input['threadId'],
      'thr_v6_blind_should_strip',
    );
    assert.deepEqual(store.queryListRunsView({ threadId: 'thr_v6_blind_should_strip' }).runs, []);
    assert.deepEqual(store.listBoard({ threadId: 'thr_v6_blind_should_strip' }).runs, []);
    const agyBlindInt = store.queryRunDetail(v6AgyRun, 'internal_gather')!;
    assert.equal(agyBlindInt.input['ephemeral'], undefined);
    assert.equal(agyBlindInt.binding['sessionMode'], 'ephemeral');
    assert.equal(agyBlindInt.binding['isolatedBlind'], true);
    assert.equal(agyBlindInt.sessionKey, null);

    // 相邻非盲持久席保留持久态
    const v6PersistStart = store.openV6Room({
      requestId: 'w2-b7-v6-open-persist',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: null,
      blind: false,
      brief: 'V6 non-blind persistent seat',
      members: [
        { id: 'c_persist', role: 'advisor', adapter: 'codex-gpt', ephemeral: false, threadId: 'thr_v6_persist_keep' },
      ],
    });
    const pRun = store.queryRunDetail(v6PersistStart.runIds[0]!, 'internal_gather')!;
    assert.equal(pRun.input['ephemeral'], false);
    assert.equal(pRun.binding['pendingThreadId'], 'thr_v6_persist_keep');
    assert.equal(pRun.binding['sessionMode'], undefined);
    assert.equal(pRun.binding['isolatedBlind'], undefined);

    // 返工回归 #2：后继正式盲审（默认 Store 预留 / Sidecar step 预留 / 自动 review 预留）保留 Codex 席位声明供内部审计，相邻非盲 continue 不回流历史 threadId
    const baseConsult = store.openV6Room({
      requestId: 'w2-rework-b2-open',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: null,
      blind: false,
      brief: 'open room for subsequent blind step',
      members: [{ id: 'base1', role: 'advisor', adapter: 'agy-acp' }],
    });
    const baseDone = store.settleRunAndAdvanceWithSavepoint({
      runId: baseConsult.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: baseConsult.solicitPostId!, payload: { text: 'base done' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'consult_gathered',
            anchor: { stage: 'consult' },
          }),
        },
      }),
    });
    // 2a. 默认 Store 预留（无 buildReserveInput）新增声明 ephemeral:false + threadId 的 Codex 席并同次开启盲审
    const defaultStepBlind = store.stepV6Room({
      requestId: 'w2-rework-b2-default-blind',
      caseId: baseConsult.caseId,
      expectedRevision: baseDone.revision,
      instanceId: 'sc-1',
      addMembers: [
        {
          id: 'c_step_def',
          role: 'advisor',
          adapter: 'codex-gpt',
          ephemeral: false,
          threadId: 'thr_step_default_audit',
        },
      ],
      blind: true,
      targetMembers: ['c_step_def'],
    });
    const defBlindInt = store.queryRunDetail(defaultStepBlind.runIds![0]!, 'internal_gather')!;
    assert.equal(defBlindInt.input['threadId'], 'thr_step_default_audit');
    assert.equal(defBlindInt.input['ephemeralTriState'], 'persistent');
    assert.equal(defBlindInt.input['ephemeral'], true);
    assert.equal(defBlindInt.binding['sessionMode'], 'ephemeral');
    assert.equal(defBlindInt.binding['ephemeralReason'], 'forced_independent_consult');
    assert.equal(defBlindInt.binding['isolatedBlind'], true);
    assert.equal(defBlindInt.binding['pendingThreadId'], undefined);
    assert.equal(defBlindInt.sessionKey, null);
    assert.equal('threadId' in store.queryRunDetail(defBlindInt.runId, 'external')!.input, false);

    // 2b. Sidecar step 注入预留（buildReserveInputForV6StepPlan）新增另一声明席并同次开启盲审
    const defBlindSolicitId = store.queryCaseStatus(baseConsult.caseId)!.currentQ;
    const afterDefBlind = store.settleRunAndAdvanceWithSavepoint({
      runId: defBlindInt.runId,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: defBlindSolicitId, payload: { text: 'def blind ok' } },
      planAdvance: () => ({
        broadcast: {
          kind: 'gather',
          refPostId: defBlindSolicitId,
          payload: { kind: 'gather', independentReview: true, replies: [{ memberId: 'c_step_def', runId: defBlindInt.runId }] },
        },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'consult_gathered',
            anchor: { stage: 'consult' },
          }),
        },
      }),
    });
    const sidecarStepBlind = store.stepV6Room({
      requestId: 'w2-rework-b2-sidecar-blind',
      caseId: baseConsult.caseId,
      expectedRevision: afterDefBlind.revision,
      instanceId: 'sc-1',
      addMembers: [
        {
          id: 'c_step_sc',
          role: 'advisor',
          adapter: 'codex-gpt',
          ephemeral: false,
          threadId: 'thr_step_sidecar_audit',
        },
      ],
      blind: true,
      targetMembers: ['c_step_sc'],
      buildReserveInput: (p) => buildReserveInputForV6StepPlan({ store, instanceId: 'sc-1', ...p }),
    });
    const scBlindInt = store.queryRunDetail(sidecarStepBlind.runIds![0]!, 'internal_gather')!;
    assert.equal(scBlindInt.input['threadId'], 'thr_step_sidecar_audit');
    assert.equal(scBlindInt.input['ephemeralTriState'], 'persistent');
    assert.equal(scBlindInt.input['ephemeral'], true);
    assert.equal(scBlindInt.binding['sessionMode'], 'ephemeral');
    assert.equal(scBlindInt.binding['ephemeralReason'], 'forced_independent_consult');
    assert.equal(scBlindInt.binding['isolatedBlind'], true);
    assert.equal(scBlindInt.binding['pendingThreadId'], undefined);
    assert.equal(scBlindInt.sessionKey, null);
    assert.equal('threadId' in store.queryRunDetail(scBlindInt.runId, 'external')!.input, false);

    // 2c. 相邻非盲 continue（默认 Store 与 Sidecar 注入）均不得将历史初始 threadId 重新解释为本轮显式覆盖
    const scBlindSolicitId = store.queryCaseStatus(baseConsult.caseId)!.currentQ;
    const afterScBlind = store.settleRunAndAdvanceWithSavepoint({
      runId: scBlindInt.runId,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: scBlindSolicitId, payload: { text: 'sc blind ok' } },
      planAdvance: () => ({
        broadcast: {
          kind: 'gather',
          refPostId: scBlindSolicitId,
          payload: { kind: 'gather', independentReview: true, replies: [{ memberId: 'c_step_sc', runId: scBlindInt.runId }] },
        },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'consult_gathered',
            anchor: { stage: 'consult' },
          }),
        },
      }),
    });
    const nonBlindDefStep = store.stepV6Room({
      requestId: 'w2-rework-b2-nonblind-def',
      caseId: baseConsult.caseId,
      expectedRevision: afterScBlind.revision,
      instanceId: 'sc-1',
      next: 'continue',
      targetMembers: ['c_step_def'],
    });
    assert.equal(
      store.queryRunDetail(nonBlindDefStep.runIds![0]!, 'internal_gather')!.input['threadId'],
      undefined,
    );
    const afterNonBlindDef = store.settleRunAndAdvanceWithSavepoint({
      runId: nonBlindDefStep.runIds![0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'consult_gathered',
            anchor: { stage: 'consult' },
          }),
        },
      }),
    });
    const nonBlindScStep = store.stepV6Room({
      requestId: 'w2-rework-b2-nonblind-sc',
      caseId: baseConsult.caseId,
      expectedRevision: afterNonBlindDef.revision,
      instanceId: 'sc-1',
      next: 'continue',
      targetMembers: ['c_step_sc'],
      buildReserveInput: (p) => buildReserveInputForV6StepPlan({ store, instanceId: 'sc-1', ...p }),
    });
    assert.equal(
      store.queryRunDetail(nonBlindScStep.runIds![0]!, 'internal_gather')!.input['threadId'],
      undefined,
    );

    // 2d. 自动评审入口 buildReviewSolicitReservation(ctx) 保留 Codex reviewer 声明供内部审计，同时强转临时隔离
    const rlAuto = store.openV6Room({
      requestId: 'w2-rework-b2-rl-auto',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: 'verify_loop',
      brief: 'auto review preserves audit declaration',
      members: [
        { id: 'author', role: 'author', adapter: 'agy-acp' },
        { id: 'rev', role: 'reviewer', adapter: 'codex-gpt', ephemeral: false, threadId: 'thr_auto_rev_audit' },
      ],
    });
    const rlCaseDetail = store.queryCaseDetailAllPosts(rlAuto.caseId, { viewer: 'internal_gather' })!;
    const rlPlan = reconstructPlanFromV6Room({
      template: rlCaseDetail.template,
      brief: rlCaseDetail.brief,
      title: rlCaseDetail.title,
      config: rlCaseDetail.config,
      members: rlCaseDetail.members,
    });
    const rlAuthorRun = store.queryRunDetail(rlAuto.runIds[0]!, 'internal_gather')!;
    const autoPlan = buildReviewSolicitReservation({
      ctx: {
        store,
        caseDetail: rlCaseDetail,
        plan: rlPlan,
        runDetail: rlAuthorRun,
        effectiveStatus: 'completed',
        effectiveReason: 'end_turn',
        parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
        reviewBasis: null,
        sameAsPreviousDelivery: false,
        artifactPath: null,
      },
      plan: rlPlan,
      deliveryPostId: 1,
      cycle: 0,
      workspaceId: rlAuthorRun.workspaceId,
    });
    const autoRevSpec = autoPlan.reserve!.runs[0]!;
    assert.equal(autoRevSpec.inputPayload?.['threadId'], 'thr_auto_rev_audit');
    assert.equal(autoRevSpec.inputPayload?.['ephemeralTriState'], 'persistent');
    assert.equal(autoRevSpec.inputPayload?.['ephemeral'], true);
    assert.equal(autoRevSpec.initialBinding?.['sessionMode'], 'ephemeral');
    assert.equal(autoRevSpec.initialBinding?.['ephemeralReason'], 'forced_review');
    assert.equal(autoRevSpec.initialBinding?.['isolatedBlind'], true);
    assert.equal(autoRevSpec.pendingThreadId, null);
    assert.equal(autoRevSpec.sessionKey, null);

    // 返工回归 #3：startMultiMemberCase 仅传顶层 ephemeralTriState:'ephemeral' / 'persistent' 时初始 binding 严格等价
    const triEphCase = store.startMultiMemberCase({
      requestId: 'w2-rework-b3-tri-eph',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'top ephemeralTriState ephemeral',
        independentReview: false,
        ephemeralTriState: 'ephemeral',
        members: [{ id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' }],
      },
    });
    const triEphRun = store.queryRunDetail(triEphCase.runIds[0]!, 'internal_gather')!;
    assert.equal(triEphRun.input['ephemeral'], true);
    assert.equal(triEphRun.binding['sessionMode'], 'ephemeral');
    assert.equal(triEphRun.binding['ephemeralReason'], 'case_explicit_ephemeral');
    assert.equal(triEphRun.binding['isolatedBlind'], undefined);
    assert.equal(triEphRun.binding['pendingThreadId'], undefined);

    const triPersistCase = store.startMultiMemberCase({
      requestId: 'w2-rework-b3-tri-persist',
      instanceId: 'sc-1',
      projectId: 'proj-b7-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'top ephemeralTriState persistent',
        independentReview: false,
        ephemeralTriState: 'persistent',
        codexDefaultEphemeral: true,
        members: [{ id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' }],
      },
    });
    const triPersistRun = store.queryRunDetail(triPersistCase.runIds[0]!, 'internal_gather')!;
    assert.equal(triPersistRun.input['ephemeral'], false);
    assert.equal(triPersistRun.binding['sessionMode'], undefined);
    assert.equal(triPersistRun.binding['ephemeralReason'], undefined);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave2-B2/B3/B4/B5：原 Q1 补缺卷、并发重跑不提前齐卷、重跑失败沿用旧答卷、Q2 广播后 Q1 不复活与局部 publish', async () => {
  assert.deepEqual(
    computeProtocolSuggestedActions({ exit: buildProtocolExitFact({ class: 'fault', reason: 'review_incomplete', anchor: { stage: 'review' } }) }),
    ['step', 'step:review', 'close'],
  );
  assert.deepEqual(
    computeProtocolSuggestedActions({ exit: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: { stage: 'review' } }) }),
    ['step:review', 'close'],
  );

  const ctrls = new Map<string, FakeRunController>();
  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      ctrls.set(ctx.runId, ctrl);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted({ activityText: `ACT_${ctx.memberId}` });
    },
  });
  const env = makeServiceEnv('ovsr-w2-q1-', driver);
  const store = await openStore(':memory:');
  const engine = new CaseEngine({ instanceId: 'sc-w2', store, drivers: env.registry, signals: env.signals, runsDir: env.runsDir });
  const service = new SidecarService({ engine, store, drivers: env.registry });

  try {
    // 1. 并发重跑 [A, B] 不提前齐卷 + A2 失败沿用旧答卷 A1
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'w2-q1-start',
        brief: 'Q1 refill race test',
        projectPath: env.repoDir,
        blind: true,
        maxRuns: 10,
        members: [
          { id: 'A', role: 'advisor', profile: 'fake', adapter: 'fake' },
          { id: 'B', role: 'advisor', profile: 'fake', adapter: 'fake' },
        ],
      },
    })) as { caseId: string; runIds: string[]; solicitPostId: number };
    const q1 = started.solicitPostId;
    await waitUntil(() => ctrls.size === 2);
    const [a1Run, b1Run] = started.runIds as [string, string];
    ctrls.get(a1Run)!.complete({ reportText: 'REPLY_A1_KEEP' });
    await waitUntil(() => store.queryRunStatus(a1Run, 'internal_gather')?.status === 'completed');
    ctrls.get(b1Run)!.fail('temp_net_err');
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const failStatus = store.queryCaseStatus(started.caseId)!;
    assert.equal(failStatus.blockingBlind.state, 'failed_incomplete');
    assert.equal(failStatus.blockingBlind.solicitPostId, q1);
    assert.equal(failStatus.blindReviewPending, false);

    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { action: 'step', requestId: 'w2-q1-bad-member', caseId: started.caseId, expectedRevision: failStatus.revision, next: 'continue', targetMembers: ['Z'] } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    // V6 原 Q1 补跑仅允许补缺卷成员 B，禁重跑已交卷成员 A
    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { action: 'step', requestId: 'w2-q1-replied-a', caseId: started.caseId, expectedRevision: failStatus.revision, next: 'continue', targetMembers: ['A', 'B'] } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'target_already_replied',
    );

    const rerun = (await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'w2-q1-rerun-b', caseId: started.caseId, expectedRevision: failStatus.revision, next: 'continue', targetMembers: ['B'] },
    })) as { runIds: string[]; plan: { reuseSolicitPostId?: number; launchKind?: string } };
    assert.equal(rerun.plan.launchKind, 'reuse_blind_solicit');
    assert.equal(rerun.plan.reuseSolicitPostId, q1);
    assert.equal(store.queryCaseStatus(started.caseId)?.currentQ, q1);
    const b2Run = rerun.runIds[0]!;
    await waitUntil(() => ctrls.has(b2Run));

    ctrls.get(b2Run)!.complete({ reportText: 'REPLY_B2_DONE' });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const gathersEnd = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!.posts.filter((p) => p.kind === 'gather');
    assert.equal(gathersEnd.length, 1);
    assert.equal((gathersEnd[0]!.payload['replyPostIds'] as number[]).length, 2);
    assert.equal(JSON.stringify(gathersEnd[0]!.payload).includes('REPLY_A1_KEEP'), true);
    assert.equal(JSON.stringify(gathersEnd[0]!.payload).includes('REPLY_B2_DONE'), true);

    // 2. Q1 失败 -> 显式 blind:true 创建 Q2 -> Q2 广播后 Q1 永不复活
    const q2Case = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'w2-q2-start',
        brief: 'Q1 superseded by Q2',
        projectPath: env.repoDir,
        blind: true,
        maxRuns: 10,
        members: [
          { id: 'A', role: 'advisor', profile: 'fake', adapter: 'fake' },
          { id: 'B', role: 'advisor', profile: 'fake', adapter: 'fake' },
        ],
      },
    })) as { caseId: string; runIds: string[]; solicitPostId: number };
    const oldQ1 = q2Case.solicitPostId;
    await waitUntil(() => ctrls.has(q2Case.runIds[0]!) && ctrls.has(q2Case.runIds[1]!));
    ctrls.get(q2Case.runIds[0]!)!.complete({ reportText: 'OLD_Q1_SECRET_A' });
    ctrls.get(q2Case.runIds[1]!)!.fail('old_b_fail');
    await waitUntil(() => store.queryCaseStatus(q2Case.caseId)?.state === 'waiting');

    const q2Start = (await service.handleCall({
      op: 'case',
      input: { action: 'step', requestId: 'w2-q2-new', caseId: q2Case.caseId, expectedRevision: store.queryCaseStatus(q2Case.caseId)!.revision, blind: true },
    })) as { runIds: string[]; plan: { reuseSolicitPostId?: number } };
    assert.equal(q2Start.plan.reuseSolicitPostId, undefined);
    await waitUntil(() => ctrls.has(q2Start.runIds[0]!) && ctrls.has(q2Start.runIds[1]!));
    ctrls.get(q2Start.runIds[0]!)!.complete({ reportText: 'Q2_PUBLIC_A' });
    ctrls.get(q2Start.runIds[1]!)!.complete({ reportText: 'Q2_PUBLIC_B' });
    await waitUntil(() => store.queryCaseStatus(q2Case.caseId)?.state === 'waiting');

    const afterQ2 = store.queryCaseStatus(q2Case.caseId)!;
    assert.equal(afterQ2.blindReviewPending, false);
    assert.deepEqual(afterQ2.blockingBlind, { blocked: false, state: null, solicitPostId: null });
    assert.equal(store.checkRunEligibleForWorkerSource(q2Case.runIds[0]!).eligible, false);
    assert.throws(
      () => store.publishBroadcastAndReserve({ requestId: 'w2-pub-old-q1', caseId: q2Case.caseId, solicitPostId: oldQ1 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'no_ready_blind_review',
    );

    // 3. 局部 publish（0 回复拒收 blind_review_empty；有回复写 incomplete:true, missingMembers 并仅投递选中集）
    const emptyCase = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'w2-empty-start',
        brief: 'empty blind publish',
        projectPath: env.repoDir,
        blind: true,
        members: [
          { id: 'A', role: 'advisor', profile: 'fake', adapter: 'fake' },
          { id: 'B', role: 'advisor', profile: 'fake', adapter: 'fake' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => ctrls.has(emptyCase.runIds[0]!) && ctrls.has(emptyCase.runIds[1]!));
    ctrls.get(emptyCase.runIds[0]!)!.fail('fail_a');
    ctrls.get(emptyCase.runIds[1]!)!.fail('fail_b');
    await waitUntil(() => store.queryCaseStatus(emptyCase.caseId)?.state === 'waiting');

    const emptyRev = store.queryCaseStatus(emptyCase.caseId)!.revision;
    await assert.rejects(
      () => service.handleCall({ op: 'case', input: { action: 'step', requestId: 'w2-empty-pub', caseId: emptyCase.caseId, expectedRevision: emptyRev, publish: true } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'blind_review_empty',
    );
    assert.throws(
      () => store.publishBroadcastAndReserve({ requestId: 'w2-empty-pub-direct', caseId: emptyCase.caseId }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'blind_review_empty',
    );

    const partialSt = store.openV6Room({
      requestId: 'w2-part-start',
      instanceId: 'sc-w2',
      projectId: 'proj-part',
      projectRoot: env.repoDir,
      frozenCwd: env.repoDir,
      workspace: makeWs(env.repoDir),
      policy: null,
      blind: true,
      brief: 'partial publish test',
      members: [
        { id: 'A', role: 'advisor', profile: 'fake', adapter: 'fake' },
        { id: 'B', role: 'advisor', profile: 'fake', adapter: 'fake' },
      ],
    });
    const partQ = partialSt.solicitPostId!;
    const a1Settled = store.settleRunAndAdvanceWithSavepoint({ runId: partialSt.runIds[0]!, instanceId: 'sc-w2', status: 'completed', reply: { refPostId: partQ, payload: { text: 'SUPERSEDED_OLD_A1' } } });
    // 在运行态预留 A 的替代 Run（触发同 Q 旧答卷归档为 supersededReply:true），再令 B 失败落 waiting
    const a2Res = store.reserveCaseRuns({
      caseId: partialSt.caseId,
      segment: 1,
      instanceId: 'sc-w2',
      kind: 'resume',
      stage: 'consult',
      existingTriggerPostId: partQ,
      runs: [{ memberId: 'A', adapter: 'fake', purpose: 'consult', access: 'read', inputPayload: { resumeKind: 'review' }, turnContext: { stage: 'consult', solicitPostId: partQ } }],
    });
    const a2Settled = store.settleRunAndAdvanceWithSavepoint({
      runId: a2Res.reservedRunIds[0]!,
      instanceId: 'sc-w2',
      status: 'completed',
      reply: { refPostId: partQ, payload: { text: 'SELECTED_NEW_A2' } },
    });
    const b1Fail = store.settleRunAndAdvanceWithSavepoint({
      runId: partialSt.runIds[1]!,
      instanceId: 'sc-w2',
      status: 'failed',
      reason: 'b_fail',
      planAdvance: () => ({ transitionToWaiting: { exitFact: buildProtocolExitFact({ class: 'fault', reason: 'partial_failure', anchor: { stage: 'consult', solicitPostId: partQ } }) } }),
    });
    assert.ok(a1Settled.replyPostId && a2Settled.replyPostId);

    const pubPart = store.stepV6Room({ requestId: 'w2-part-pub', caseId: partialSt.caseId, expectedRevision: b1Fail.revision, publish: true });
    assert.equal(pubPart.executed, false);
    assert.equal(pubPart.plan.kind, 'mutate_only');
    assert.equal(store.queryCaseStatus(partialSt.caseId)?.reason, 'published');
    const pubGather = store.queryCaseDetailAllPosts(partialSt.caseId, { viewer: 'internal_gather' })!.posts.find((p) => p.id === pubPart.broadcastPostId)!;
    assert.equal(pubGather.payload['incomplete'], true);
    assert.deepEqual(pubGather.payload['missingMembers'], ['B']);
    assert.deepEqual(pubGather.payload['replyPostIds'], [a2Settled.replyPostId]);

    const contRes = store.stepV6Room({
      requestId: 'w2-part-cont',
      caseId: partialSt.caseId,
      expectedRevision: pubPart.revision,
      instanceId: 'sc-w2',
      next: 'continue',
      targetMembers: ['B'],
    });
    const contBundle = buildMultiMemberPromptBundle({ store, caseId: partialSt.caseId, segment: contRes.segment, runId: contRes.runIds![0]!, memberId: 'B', brief: 'follow up', runsDir: env.runsDir, inlinePeerActive: false, allowedAskTargets: [] });
    assert.equal(contBundle.rawPrompt.includes('SELECTED_NEW_A2'), true);
    assert.equal(contBundle.rawPrompt.includes('SUPERSEDED_OLD_A1'), false);

    // 4. resolveStepPlan 单独核验 invalid_target_member
    const compiledPlan = compileCasePlan({
      template: 'consult',
      protocolVersion: PROTOCOL_VERSION,
      brief: 'b',
      title: 't',
      independentReview: true,
      members: [
        { id: 'A', role: 'advisor', workerId: 'fake', adapter: 'fake' },
        { id: 'B', role: 'advisor', workerId: 'fake', adapter: 'fake' },
        { id: 'C', role: 'advisor', workerId: 'fake', adapter: 'fake' },
      ],
    });
    const blindRoom: V6RoomConfig = {
      version: 6,
      kind: 'room',
      policy: null,
      blind: true,
      nextInlineSlot: 4,
      rosterRevision: 1,
      removedMemberIds: [],
    };
    assert.throws(
      () =>
        resolveStepPlan({
          plan: compiledPlan,
          v6Room: blindRoom,
          caseState: 'waiting',
          currentV: 0,
          currentQ: 10,
          remainingRuns: 5,
          unresolvedRunIds: [],
          exitFact: buildProtocolExitFact({ class: 'fault', reason: 'partial_failure', anchor: { stage: 'consult', solicitPostId: 10 } }),
          blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
          incompleteBlindSolicit: { solicitPostId: 10, stage: 'consult', requiredMembers: ['A', 'B'], repliedMembers: ['A'], missingMembers: ['B'], hasValidReply: true },
          next: 'continue',
          targetMembers: ['C'],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_target_member',
    );
  } finally {
    store.close();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('Wave2-B6：salon_blind 正常首轮持久 seed 保留且被临时重跑替代的旧 seed 禁解锁复用', async () => {
  const dir = makeTempDir('ovsr-w2-b6-');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const started = store.openV6Room({
      requestId: 'w2-b6-start',
      instanceId: 'sc-1',
      projectId: 'proj-b6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: 'round_robin',
      blind: true,
      brief: 'salon blind seed replacement test',
      maxRuns: 8,
      members: [
        { id: 'p1', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
        { id: 'p2', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    const q1 = started.solicitPostId!;
    const [p1SeedRun, p2Run] = started.runIds as [string, string];

    store.markBeforeSend({ runId: p1SeedRun, instanceId: 'sc-1', binding: { sessionMode: 'persistent', threadId: 'thr_p1_seed', turnId: 'turn_seed_1' }, turnId: 'turn_seed_1' });
    store.settleRunAndAdvanceWithSavepoint({ runId: p1SeedRun, instanceId: 'sc-1', status: 'completed', reply: { refPostId: q1, payload: { text: 'P1_SEED_REPLY' } } });

    const caseBefore = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    const unlockedKeep = planMemberSessionReuse({
      phase: 'reserve',
      store,
      caseDetail: caseBefore,
      runId: 'run-probe-keep',
      memberId: 'p1',
      adapter: 'codex-gpt',
      access: 'read',
      purpose: 'consult',
      runInput: { turnContext: { stage: 'salon_turn', round: 2 } },
      publishingSolicitPostId: q1,
      publishingSelectedRunIds: new Set([p1SeedRun]),
    });
    assert.equal(unlockedKeep.mode, 'resume');
    assert.equal(unlockedKeep.threadId, 'thr_p1_seed');

    // 在运行态预留 p1 的临时替代重跑，再令 p2 失败进入 waiting
    const rerunRes = store.reserveCaseRuns({
      caseId: started.caseId,
      segment: 1,
      instanceId: 'sc-1',
      kind: 'resume',
      stage: 'salon_blind',
      existingTriggerPostId: q1,
      runs: [{ memberId: 'p1', adapter: 'codex-gpt', purpose: 'consult', access: 'read', inputPayload: { resumeKind: 'review', explicitReviewRetry: true, ephemeral: true }, initialBinding: { sessionMode: 'ephemeral' }, turnContext: { stage: 'salon_blind', round: 1, solicitPostId: q1 } }],
    });
    const p1RetrySettled = store.settleRunAndAdvanceWithSavepoint({
      runId: rerunRes.reservedRunIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: q1, payload: { text: 'P1_RETRY_A2_REPLY' } },
    });
    assert.ok(p1RetrySettled.replyPostId);
    store.settleRunAndAdvanceWithSavepoint({
      runId: p2Run,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'p2_err',
      planAdvance: () => ({ transitionToWaiting: { exitFact: buildProtocolExitFact({ class: 'fault', reason: 'partial_failure', anchor: { stage: 'salon_blind', solicitPostId: q1 } }) } }),
    });

    store.publishBroadcastAndReserve({ requestId: 'w2-b6-pub', caseId: started.caseId, solicitPostId: q1 });

    const caseAfter = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    for (const phase of ['reserve', 'launch'] as const) {
      const plan = planMemberSessionReuse({ phase, store, caseDetail: caseAfter, runId: `run-probe-${phase}`, memberId: 'p1', adapter: 'codex-gpt', access: 'read', purpose: 'consult', cwd: dir, runInput: { turnContext: { stage: 'salon_turn', round: 2 } } });
      assert.equal(plan.mode, 'seed');
      assert.equal(plan.sessionResetReason, 'prior_blind_superseded');
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave2-P1 选卷隔离：未广播/局部公开不泄漏、原 Q 跨段补卷合法合卷、排除替代旧答卷与普通 consult 禁猜 outcome', async () => {
  const dir = makeTempDir('ovsr-w2-p1-sel-');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const startBlind = (reqId: string, brief: string) =>
      store.openV6Room({
        requestId: reqId,
        instanceId: 'sc-1',
        projectId: 'proj-p1-sel',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: ws,
        policy: null,
        blind: true,
        brief,
        maxRuns: 8,
        members: [
          { id: 'A', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
          { id: 'B', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      });

    const resumeRefill = (reqId: string, caseId: string, rev: number, qId: number, members: readonly ('A' | 'B')[]) =>
      store.stepV6Room({
        requestId: reqId,
        caseId,
        expectedRevision: rev,
        instanceId: 'sc-1',
        next: 'continue',
        targetMembers: [...members],
        buildReserveInput: ({ caseId: cid, segment }) => ({
          caseId: cid,
          segment,
          instanceId: 'sc-1',
          kind: 'turn',
          stage: 'consult',
          existingTriggerPostId: qId,
          runs: members.map((m) => ({
            memberId: m,
            adapter: m === 'A' ? 'agy-acp' : 'codex-gpt',
            purpose: 'consult',
            access: 'read' as const,
            inputPayload: { resumeKind: 'review' },
            turnContext: { stage: 'consult' as const, solicitPostId: qId },
          })),
        }),
      });
    const failPartialPlan = (qId: number) => () => ({
      transitionToWaiting: { exitFact: buildProtocolExitFact({ class: 'fault', reason: 'partial_failure', anchor: { stage: 'consult', solicitPostId: qId } }) },
    });

    // 1. 盲审未广播 & 局部公开（incomplete:true）严禁返回 selectedReports
    const blindPart = startBlind('p1-sel-partial', 'partial blind no selectedReports');
    const partQ = blindPart.solicitPostId!;
    store.settleRunAndAdvanceWithSavepoint({ runId: blindPart.runIds[0]!, instanceId: 'sc-1', status: 'completed', result: { reportBytes: 111 }, reply: { refPostId: partQ, payload: { text: 'approve everything' } } });
    const bFail = store.settleRunAndAdvanceWithSavepoint({ runId: blindPart.runIds[1]!, instanceId: 'sc-1', status: 'failed', reason: 'err_b', planAdvance: failPartialPlan(partQ) });
    assert.equal('selectedReports' in store.queryCaseStatusView(blindPart.caseId)!, false);
    store.stepV6Room({ requestId: 'p1-sel-part-pub', caseId: blindPart.caseId, expectedRevision: bFail.revision, publish: true });
    assert.equal('selectedReports' in store.queryCaseStatusView(blindPart.caseId)!, false);

    // 2. 原 Q 跨段补卷合卷（s1 A1 跨段入选 + s2 B2 补卷），普通 consult 禁猜 outcome
    const cross = startBlind('p1-sel-cross', 'cross-segment refill');
    const cq = cross.solicitPostId!;
    const ca1 = store.settleRunAndAdvanceWithSavepoint({
      runId: cross.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportBytes: 210 },
      reply: { refPostId: cq, payload: { text: 'approve', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } } },
    });
    const cb1 = store.settleRunAndAdvanceWithSavepoint({ runId: cross.runIds[1]!, instanceId: 'sc-1', status: 'failed', reason: 'err_b1', planAdvance: failPartialPlan(cq) });
    const cb2Run = resumeRefill('p1-sel-cross-res', cross.caseId, cb1.revision, cq, ['B']).runIds![0]!;
    const cb2 = store.settleRunAndAdvanceWithSavepoint({
      runId: cb2Run,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportBytes: 220 },
      reply: { refPostId: cq, payload: { text: 's2 B2' } },
      planAdvance: ({ replyPostId }) => ({
        broadcast: {
          kind: 'gather',
          refPostId: cq,
          toMembers: ['A', 'B'],
          payload: {
            kind: 'gather',
            solicitPostId: cq,
            independentReview: true,
            replyPostIds: [ca1.replyPostId!, replyPostId!],
            replies: [
              { postId: ca1.replyPostId!, memberId: 'A', runId: cross.runIds[0]! },
              { postId: replyPostId!, memberId: 'B', runId: cb2Run },
            ],
          },
        },
        transitionToWaiting: { exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', solicitPostId: cq } }) },
      }),
    });
    const crossView = store.queryCaseStatusView(cross.caseId)!;
    assert.equal(crossView.segment, 2);
    assert.deepEqual(
      crossView.selectedReports?.map((r) => ({ memberId: r.memberId, runId: r.runId, postId: r.postId, reportBytes: r.reportBytes, outcome: r.outcome })),
      [
        { memberId: 'A', runId: cross.runIds[0]!, postId: ca1.replyPostId!, reportBytes: 210, outcome: undefined },
        { memberId: 'B', runId: cb2Run, postId: cb2.replyPostId!, reportBytes: 220, outcome: undefined },
      ],
    );

    // 3. 被替代旧答卷（kind='note', supersededReply:true）自动排除，仅保留最新 A2 + B2
    const sup = startBlind('p1-sel-sup', 'superseded reply excluded');
    const sq = sup.solicitPostId!;
    const sa1 = store.settleRunAndAdvanceWithSavepoint({ runId: sup.runIds[0]!, instanceId: 'sc-1', status: 'completed', result: { reportBytes: 100 }, reply: { refPostId: sq, payload: { text: 'old A1' } } });
    // 在运行态预留 A 的替代 Run（归档 old A1），再令 B 失败并经 step 补跑 B2
    const sa2Run = store.reserveCaseRuns({
      caseId: sup.caseId,
      segment: 1,
      instanceId: 'sc-1',
      kind: 'resume',
      stage: 'consult',
      existingTriggerPostId: sq,
      runs: [{ memberId: 'A', adapter: 'agy-acp', purpose: 'consult', access: 'read', inputPayload: { resumeKind: 'review' }, turnContext: { stage: 'consult', solicitPostId: sq } }],
    }).reservedRunIds[0]!;
    const sa2 = store.settleRunAndAdvanceWithSavepoint({ runId: sa2Run, instanceId: 'sc-1', status: 'completed', result: { reportBytes: 350 }, reply: { refPostId: sq, payload: { text: 'new A2' } } });
    const sb1 = store.settleRunAndAdvanceWithSavepoint({ runId: sup.runIds[1]!, instanceId: 'sc-1', status: 'failed', reason: 'err', planAdvance: failPartialPlan(sq) });
    const sb2Run = resumeRefill('p1-sel-sup-res', sup.caseId, sb1.revision, sq, ['B']).runIds![0]!;
    const sb2 = store.settleRunAndAdvanceWithSavepoint({
      runId: sb2Run,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportBytes: 420 },
      reply: { refPostId: sq, payload: { text: 'new B2' } },
      planAdvance: ({ replyPostId }) => ({
        broadcast: {
          kind: 'gather',
          refPostId: sq,
          toMembers: ['A', 'B'],
          payload: {
            kind: 'gather',
            solicitPostId: sq,
            independentReview: true,
            replyPostIds: [sa1.replyPostId!, sa2.replyPostId!, replyPostId!],
            replies: [
              { postId: sa2.replyPostId!, memberId: 'A', runId: sa2Run },
              { postId: replyPostId!, memberId: 'B', runId: sb2Run },
            ],
          },
        },
        transitionToWaiting: { exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', solicitPostId: sq } }) },
      }),
    });
    assert.deepEqual(
      store.queryCaseStatusView(sup.caseId)!.selectedReports?.map((r) => r.postId),
      [sa2.replyPostId!, sb2.replyPostId!],
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
