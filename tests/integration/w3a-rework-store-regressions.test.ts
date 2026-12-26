// tests/integration/w3a-rework-store-regressions.test.ts — Wave 3A 评审返工 Store/盲审/来源/升级/恢复/分页回归测试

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
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { resolveSourceRunContext } from '@ovsr/drivers';
import { COMPACT_LIST_BYTE_BUDGET, openStore } from '@ovsr/store';
import { resolveSourceRunFromStore } from '../../packages/sidecar/src/dispatch-context.ts';
import { buildFinalStopReceipt } from '../../packages/sidecar/src/engine-helpers.ts';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  const key = `git:${norm.toLowerCase()}`;
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: key,
    repoKey: `${key}/.git`,
    cwdRel: '.',
    gitState: 'git',
  };
}

test('回归 #4：盲审全出口封堵——source-context 来源绕读、list(threadId) 侧信道、reconcile 与 case_detail.members', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-rework-blind-'));
  const runsDir = path.join(dir, 'runs-v4');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);
    const started = store.startMultiMemberCase({
      requestId: 'rb-start-1',
      instanceId: 'sc-1',
      projectId: 'proj-rb',
      projectRoot: ws.checkoutRoot,
      frozenCwd: ws.cwd,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '盲审来源绕读回归',
        independentReview: true,
        maxRuns: 8,
        members: [
          { id: 'r1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt', sessionKey: 'sec-sess-1', memoryKey: 'sec-mem-1' },
          { id: 'r2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const [run1] = started.runIds as [string, string];
    const runDir = path.join(runsDir, run1);
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    fs.writeFileSync(reportPath, 'SYNTHETIC_BLIND_SECRET_CONTENT', 'utf8');

    store.markBeforeSend({ runId: run1, instanceId: 'sc-1', binding: { threadId: 'thr-blind-secret' }, turnId: 'turn-1' });
    store.settleRunAndAdvanceWithSavepoint({
      runId: run1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { artifactPath: reportPath, reportPreview: 'SECRET_PREVIEW' },
      reply: { refPostId: started.solicitPostId!, payload: { text: 'SECRET_REPLY' } },
    });

    // 1. 来源引用（resolveSourceRunFromStore -> resolveSourceContext）必须被拦为 source_blind_hidden，绝不读取 report.md
    const sourceRec = resolveSourceRunFromStore(store, runsDir, run1);
    assert.ok(sourceRec);
    assert.equal(sourceRec.hidden, true);
    assert.equal(sourceRec.blindPending, true);
    assert.equal(sourceRec.visible, false);
    assert.equal(sourceRec.reportPath, undefined);
    const resolved = resolveSourceRunContext({
      sourceRun: sourceRec,
      requestedSourceRunId: run1,
      sourceMode: 'default',
      targetCheckoutRoot: ws.checkoutRoot,
      targetCheckoutKey: ws.checkoutKey,
      runsDir,
    });
    assert.equal(resolved.ok, false);
    if (!resolved.ok) {
      assert.equal(resolved.reason, 'source_blind_hidden');
    }

    // 2. 外部去硬锁后 list(threadId) 与 reconcile 均不再因盲审阻断（但 Worker source-context 仍严格拦截未广播盲审）
    const byThread = store.queryListRunsView({ threadId: 'thr-blind-secret' });
    assert.equal(byThread.runs.length, 1);

    // 3. reconcile 外部视角不再因盲审报 blind_review_pending
    const recTarget = store.queryReconcileTarget(run1);
    assert.equal(recTarget.threadId, 'thr-blind-secret');
    assert.equal(recTarget.hiddenByBlind, false);

    // 4. case_detail.members 外部视角剥离 sessionKey / memoryKey / threadId
    const detail = store.queryCaseDetail(started.caseId)!;
    assert.equal('sessionKey' in detail.members[0]!, false);
    assert.equal('memoryKey' in detail.members[0]!, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('回归 #5：已有 v5 旧 posts_gather_uq 索引自动平滑升级，同段 ask_gather -> gather 正常提交', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v5-upgrade-'));
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    // 1. 先建库，然后人为把 posts_gather_uq 回退为旧 HEAD 的 (case_id, segment, kind) 定义模拟存量 v5 库
    const init = await openStore(dbPath);
    init.close();
    const sqlite = await import('node:sqlite');
    const raw = new sqlite.DatabaseSync(dbPath);
    raw.exec(`
      DROP INDEX posts_gather_uq;
      CREATE UNIQUE INDEX posts_gather_uq ON posts(case_id, segment, kind) WHERE kind = 'gather';
    `);
    raw.close();

    // 2. 重新 openStore 自动安全升级索引，同 segment 连续写 ask_gather + gather 绝不炸 UNIQUE 约束
    const store = await openStore(dbPath);
    try {
      const ws = makeWs('C:/RepoV5');
      const started = store.startMultiMemberCase({
        requestId: 'v5-start',
        instanceId: 'sc-1',
        projectId: 'proj-v5',
        projectRoot: 'C:/RepoV5',
        frozenCwd: 'C:/RepoV5',
        workspace: ws,
        planInput: {
          template: 'consult',
          protocolVersion: PROTOCOL_VERSION,
          brief: '存量 v5 索引升级回归',
          maxRuns: 8,
          members: [
            { id: 'm1', role: 'advisor', workerId: 'agy-acp', canAsk: ['m2'] },
            { id: 'm2', role: 'advisor', workerId: 'codex-gpt' },
          ],
        },
      });
      // 非盲 consult 初始 current_q 应已写入 solicitPostId
      assert.equal(store.queryCaseStatus(started.caseId)?.currentQ, started.solicitPostId);

      const [r1, r2] = started.runIds as [string, string];
      const ask = store.settleRunAndAdvanceWithSavepoint({
        runId: r1,
        instanceId: 'sc-1',
        status: 'completed',
        planAdvance: () => ({
          reserve: {
            kind: 'ask_peer',
            stage: 'consult',
            triggerPost: { kind: 'question', fromMember: 'm1', toMembers: ['m2'], payload: { kind: 'ask' } },
            runs: [{ memberId: 'm2', adapter: 'codex-gpt', purpose: 'consult', access: 'read' }],
          },
        }),
      });
      const askPostId = Number(Object.keys(store.queryCaseDetail(started.caseId)!.returnHolds)[0]!);
      // 第一次同段广播：ask_gather (ref_post_id = askPostId)
      const g1 = store.settleRunAndAdvanceWithSavepoint({
        runId: ask.reservedRunIds[0]!,
        instanceId: 'sc-1',
        status: 'completed',
        reply: { refPostId: askPostId, payload: { text: '子答复' } },
        planAdvance: () => ({
          broadcast: { kind: 'ask_gather', refPostId: askPostId, payload: { askPostId } },
        }),
      });
      assert.ok(g1.broadcastPostId);
      // 第二次同段广播：主 gather (ref_post_id = solicitPostId)
      const g2 = store.settleRunAndAdvanceWithSavepoint({
        runId: r2,
        instanceId: 'sc-1',
        status: 'completed',
        reply: { refPostId: started.solicitPostId!, payload: { text: '主答复' } },
        planAdvance: () => ({
          broadcast: { kind: 'gather', refPostId: started.solicitPostId!, payload: { solicitPostId: started.solicitPostId } },
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
          },
        }),
      });
      assert.ok(g2.broadcastPostId);
      assert.notEqual(g2.broadcastPostId, g1.broadcastPostId);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('回归 #6：规划期可恢复错误保留交付、stoppedDuringSettlement+unknown 禁广播、活跃兄弟延迟退出与重叠路径写锁拦截', async () => {
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoAdv');
    // 1. planAdvance 抛可恢复 BUSY：保留已完成 Run 与 delivery，不标记 savepointRolledBack
    const c1 = store.startMultiMemberCase({
      requestId: 'adv-plan-err',
      instanceId: 'sc-1',
      projectId: 'proj-adv',
      projectRoot: 'C:/RepoAdv',
      frozenCwd: 'C:/RepoAdv',
      workspace: ws,
      planInput: {
        template: 'single',
        protocolVersion: PROTOCOL_VERSION,
        brief: '规划期可恢复错误',
        members: [{ id: 'm1', workerId: 'agy-acp' }],
      },
    });
    const planErrRes = store.settleRunAndAdvanceWithSavepoint({
      runId: c1.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: '交付应保留' } },
      planAdvance: () => {
        throw new ContractError(ERROR_CODES.BUSY, '规划期工作区忙', { reason: 'workspace_busy' });
      },
    });
    assert.equal(planErrRes.savepointRolledBack, false);
    assert.equal(planErrRes.caseState, 'waiting');
    assert.ok(planErrRes.deliveryPostId);
    assert.equal(planErrRes.currentV, planErrRes.deliveryPostId);
    assert.equal(store.queryRunStatus(c1.runIds[0]!)?.status, 'completed');

    // 2. stoppedDuringSettlement + 未停稳证据（强降 unknown）：严禁进入 planAdvance 广播/派发，且保留真实 stage
    const c2 = store.startMultiMemberCase({
      requestId: 'adv-stop-unk',
      instanceId: 'sc-1',
      projectId: 'proj-adv',
      projectRoot: 'C:/RepoAdv',
      frozenCwd: 'C:/RepoAdv',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '停机遇 unknown 禁广播',
        members: [{ id: 'm1', workerId: 'agy-acp' }],
      },
    });
    let planCalled = false;
    const stopUnk = store.settleRunAndAdvanceWithSavepoint({
      runId: c2.runIds[0]!,
      instanceId: 'sc-1',
      status: 'cancelled',
      stoppedDuringSettlement: true,
      stopEvidence: {
        protocolStop: false, forced: true, killExit: 0, exitSeen: true, closeSeen: true, residualRisk: 'descendants_unverified',
      },
      planAdvance: () => {
        planCalled = true;
        return null;
      },
    });
    assert.equal(planCalled, false, 'stoppedDuringSettlement 遇 unknown 绝不能进入 planAdvance');
    assert.equal(stopUnk.runStatus, 'unknown');
    assert.equal(stopUnk.exitFact?.anchor.stage, 'consult');

    // 3. 非盲 consult 仍有活跃兄弟 Run 时，SAVEPOINT 可恢复失败延迟退出，保持 Case running
    const c3 = store.startMultiMemberCase({
      requestId: 'adv-sibling',
      instanceId: 'sc-1',
      projectId: 'proj-adv',
      projectRoot: 'C:/RepoAdv',
      frozenCwd: 'C:/RepoAdv',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '非盲 consult 活跃兄弟延迟退出',
        independentReview: false,
        maxRuns: 2, // 启动 2 个后剩余 0，r1 发起 ask_peer 将触发 budget_exhausted
        members: [
          { id: 'm1', workerId: 'agy-acp', canAsk: ['m2'] },
          { id: 'm2', workerId: 'codex-gpt' },
        ],
      },
    });
    const sibRes = store.settleRunAndAdvanceWithSavepoint({
      runId: c3.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'consult',
          triggerPost: { kind: 'question', fromMember: 'm1', toMembers: ['m2'], payload: { kind: 'ask' } },
          runs: [{ memberId: 'm2', adapter: 'codex-gpt', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    assert.equal(sibRes.savepointRolledBack, true);
    assert.equal(sibRes.caseState, 'running', '非盲 consult 仍有活跃兄弟 Run 时必须延迟退出，保持 running');
  } finally {
    store.close();
  }
});

test('回归 #7：resumeCaseTx 全路径经 resolveResumePlan（含 publish/v0/salon/有效 V/真实 Q/hold）与 ExitEnvelope 跨段隔离、artifact UTF-8 分页与 compact 硬上限', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-rework-resume-'));
  const utf8File = path.join(dir, 'cn-report.md');
  fs.writeFileSync(utf8File, '你好世界😀测试', 'utf8');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoRes');

    // 1. publish 走统一 resolveResumePlan：拦截未释放 unknown 与非法 targetMembers，保留真实 stage=salon_blind
    const salonBlind = store.startMultiMemberCase({
      requestId: 'pub-salon-start',
      instanceId: 'sc-1',
      projectId: 'proj-res',
      projectRoot: 'C:/RepoRes',
      frozenCwd: 'C:/RepoRes',
      workspace: ws,
      planInput: {
        template: 'salon',
        protocolVersion: PROTOCOL_VERSION,
        startMode: 'blind_parallel',
        brief: '盲写圆桌 publish 回归',
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
        ],
      },
    });
    const qBlind = salonBlind.solicitPostId!;
    store.settleRunAndAdvanceWithSavepoint({
      runId: salonBlind.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: qBlind, payload: { text: 'p1 盲写' } },
    });
    const s2 = store.settleRunAndAdvanceWithSavepoint({
      runId: salonBlind.runIds[1]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: qBlind, payload: { text: 'p2 盲写' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'blind_review_pending', anchor: { stage: 'salon_blind', solicitPostId: qBlind } }),
        },
      }),
    });

    // ExitEnvelope 应直接给出精确 suggestedActions=['resume:publish', 'close'] 及规范 anchor
    const statusReady = store.queryCaseStatus(salonBlind.caseId)!;
    assert.deepEqual(statusReady.exit?.suggestedActions, ['resume:publish', 'close']);
    assert.equal(statusReady.exit?.anchor?.solicitPostId, qBlind);

    // 传入非法 targetMembers 必须被 resolveResumePlan 拒绝
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'pub-bad-target',
          caseId: salonBlind.caseId,
          expectedRevision: s2.revision,
          next: 'publish',
          targetMembers: ['ghost'],
        }),
      (e: unknown) => e instanceof ContractError && e.reason === 'unknown_target_member',
    );
    const pubOk = store.resumeCase({
      requestId: 'pub-ok',
      caseId: salonBlind.caseId,
      expectedRevision: s2.revision,
      next: 'publish',
    });
    assert.equal(pubOk.plan.stage, 'salon_blind', 'publish 确认计划必须保留真实 stage 而非硬编码 review');

    // 2. 顺序圆桌第一席完成后 resume 应推进到第二席 p2（而非重置回 p1）
    const salonSeq = store.startMultiMemberCase({
      requestId: 'seq-salon-start',
      instanceId: 'sc-1',
      projectId: 'proj-res',
      projectRoot: 'C:/RepoRes',
      frozenCwd: 'C:/RepoRes',
      workspace: ws,
      planInput: {
        template: 'salon',
        protocolVersion: PROTOCOL_VERSION,
        startMode: 'sequential',
        brief: '顺序圆桌推进测试',
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
        ],
      },
    });
    const seqEnd = store.settleRunAndAdvanceWithSavepoint({
      runId: salonSeq.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'salon_turn_ready', anchor: { stage: 'salon_turn' } }),
        },
      }),
    });
    const seqResume = store.resumeCase({
      requestId: 'seq-salon-res',
      caseId: salonSeq.caseId,
      expectedRevision: seqEnd.revision,
    });
    assert.deepEqual(seqResume.plan.targetMembers, ['p2'], '第一席 p1 完成后恢复必须推进到第二席 p2');

    // 3. review_loop 无效返工不推进 current_v，伪造 ref_post_id=deliveryId 的广播不能通过 no_gather_broadcast 检查
    const rl = store.startMultiMemberCase({
      requestId: 'rl-v-check',
      instanceId: 'sc-1',
      projectId: 'proj-res',
      projectRoot: 'C:/RepoRes',
      frozenCwd: 'C:/RepoRes',
      workspace: ws,
      planInput: {
        template: 'review_loop',
        protocolVersion: PROTOCOL_VERSION,
        brief: '有效 V 与真实评审 Q 绑定测试',
        maxRuns: 10,
        members: [
          { id: 'author', role: 'author', workerId: 'agy-acp' },
          { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
        ],
      },
    });
    const fakeGather = store.settleRunAndAdvanceWithSavepoint({
      runId: rl.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: 'V1' } },
      planAdvance: ({ deliveryPostId }) => ({
        // 故意把 gather 的 refPostId 指向 deliveryPostId（而非真实 question 帖）
        broadcast: { kind: 'gather', refPostId: deliveryPostId!, payload: { deliveryPostId } },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: { stage: 'rework', cycle: 1 } }),
        },
      }),
    });
    // 因为退出原因是 rework_disputed（无效返工），current_v 不推进；且没有真实评审 question 帖 -> rework 必报 no_gather_broadcast！
    assert.equal(fakeGather.currentV, 0, '无效返工（rework_disputed）绝不能推进 current_v');
    assert.throws(
      () =>
        store.resumeCase({
          requestId: 'rl-rework-fake-gather',
          caseId: rl.caseId,
          expectedRevision: fakeGather.revision,
          next: 'rework',
        }),
      (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL && e.reason === 'no_gather_broadcast',
    );

    // 4. closeCaseTx 正常关案归 converged 且重放完整保留 acceptedVersion / currentV
    const cClose = store.startMultiMemberCase({
      requestId: 'close-conv-start',
      instanceId: 'sc-1',
      projectId: 'proj-res',
      projectRoot: 'C:/RepoRes',
      frozenCwd: 'C:/RepoRes',
      workspace: ws,
      planInput: {
        template: 'single',
        protocolVersion: PROTOCOL_VERSION,
        title: '超长标题测试-' + '中文字符填充'.repeat(500),
        brief: '关案与 compact 首项超限 + artifact UTF-8 测试',
        members: [{ id: 'm1', workerId: 'agy-acp' }],
      },
    });
    const dClose = store.settleRunAndAdvanceWithSavepoint({
      runId: cClose.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      result: { artifactPath: utf8File },
      delivery: { payload: { summary: 'ok' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'converged', reason: 'single_completed', anchor: { stage: 'single' } }),
        },
      }),
    });
    const closed1 = store.closeCase({
      requestId: 'close-conv-1',
      caseId: cClose.caseId,
      expectedRevision: dClose.revision,
      acceptVersion: dClose.deliveryPostId!,
    });
    const closedReplay = store.closeCase({
      requestId: 'close-conv-1',
      caseId: cClose.caseId,
      expectedRevision: dClose.revision,
      acceptVersion: dClose.deliveryPostId!,
    });
    assert.equal(closedReplay.replayed, true);
    assert.equal(closedReplay.acceptedVersion, dClose.deliveryPostId);
    assert.equal(closedReplay.currentV, dClose.deliveryPostId);
    assert.equal(store.queryCaseStatus(cClose.caseId)?.exit?.exitClass, 'converged');

    // 5. artifact 兼容 Wave 2 artifactPath 且 4 字节分页严格对齐 UTF-8 码点边界，绝不产生 U+FFFD！
    let out = '';
    let off = 0;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = store.queryArtifactView({ runId: cClose.runIds[0]!, kind: 'report', offset: off, limit: 4 });
      assert.equal(page.content?.includes('\uFFFD'), false, 'UTF-8 分页绝不能出现替换字符 U+FFFD');
      out += page.content ?? '';
      if (!page.hasMore) break;
      off = page.nextOffset!;
    }
    assert.equal(out, '你好世界😀测试');

    // 6. compact 单项超长标题裁剪，整页严格 <= 6144 B
    const compactCases = store.queryCaseListView({ projectId: 'proj-res', detail: 'compact', limit: 12 });
    const bytes = Buffer.byteLength(JSON.stringify(compactCases), 'utf8');
    assert.ok(bytes <= COMPACT_LIST_BYTE_BUDGET, `compact 首项超长标题页 ${bytes}B 必须 <= 6144B`);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3.3 边界加固（C8-1/C8-2/C8-3）：盲审 stopEvidence:null 与内部停止回执、query(detail) 剥离临时轮键、artifact 任意中文 offset 零乱码与 postId 回查', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w33-store-boundaries-'));
  const runsDir = path.join(dir, 'runs-v4');
  const store = await openStore(':memory:');
  try {
    const ws = makeWs(dir);

    // --- C8-1: 盲审未公开 Run 外部投影 stopEvidence: null + 内存清理后 buildFinalStopReceipt 仍归入 stoppedRunIds ---
    const blindCase = store.startMultiMemberCase({
      requestId: 'c81-blind-stop',
      instanceId: 'sc-1',
      projectId: 'proj-c8',
      projectRoot: ws.checkoutRoot,
      frozenCwd: ws.cwd,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '盲审停止回执与 stopEvidence 脱敏',
        independentReview: true,
        members: [
          { id: 'r1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'r2', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    });
    const [blindRunId] = blindCase.runIds as [string, string];
    store.markBeforeSend({ runId: blindRunId, instanceId: 'sc-1' });
    store.settleRunAndAdvanceWithSavepoint({
      runId: blindRunId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'user_stop',
      stopEvidence: {
        protocolStop: true,
        forced: false,
        killExit: null,
        exitSeen: true,
        closeSeen: true,
        residualRisk: null,
      },
    });

    // 外部去敌手硬锁后真实 stopEvidence 对外可见
    const extStatus = store.queryRunStatus(blindRunId)!;
    const extStatusView = store.queryRunStatusView(blindRunId)!;
    const extDetail = store.queryRunDetail(blindRunId)!;
    const extDetailView = store.queryRunDetailView(blindRunId)!;
    assert.equal(extStatus.hidden, undefined);
    assert.equal(extStatus.stopEvidence?.protocolStop, true);
    assert.equal(extStatusView.stopEvidence?.protocolStop, true);
    assert.equal(extDetail.hidden, undefined);
    assert.equal(extDetail.stopEvidence?.protocolStop, true);
    assert.equal(extDetailView.stopEvidence?.protocolStop, true);

    // 内部视角保留真实 stopEvidence
    const intStatus = store.queryRunStatus(blindRunId, 'internal_gather')!;
    assert.equal(intStatus.stopEvidence?.protocolStop, true);

    // 盲审隐藏态本地停稳并清理内存记录（getRecordedStopEvidence 返回 undefined）后，buildFinalStopReceipt 必须归入 stoppedRunIds 而非 unresolvedRunIds，且绝不透出 stopEvidence
    const stopReceipt = buildFinalStopReceipt({
      store,
      requestId: 'stop-req-blind-c81',
      caseId: blindCase.caseId,
      targetRunIds: [blindRunId],
      fallbackRevision: 1,
      externalBlockedRuns: new Set(),
      getRecordedStopEvidence: () => undefined,
    });
    assert.deepEqual(stopReceipt['stoppedRunIds'], [blindRunId]);
    assert.deepEqual(stopReceipt['unresolvedRunIds'], []);
    assert.equal('stopEvidence' in stopReceipt, false);
    assert.equal(JSON.stringify(stopReceipt).includes('protocolStop'), false);

    // --- C8-2: query(detail) 外部视图剥离临时轮 binding.threadId 与 codex-thread: 键（持久轮与 internal_gather 保留） ---
    const ephCase = store.startMultiMemberCase({
      requestId: 'c82-ephemeral-detail',
      instanceId: 'sc-1',
      projectId: 'proj-c8',
      projectRoot: ws.checkoutRoot,
      frozenCwd: ws.cwd,
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '临时轮 detail 脱敏回归',
        independentReview: false,
        members: [
          { id: 'ep', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
          { id: 'ps', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    });
    const [ephRunId, persRunId] = ephCase.runIds as [string, string];
    store.reserveKeys({
      runId: ephRunId,
      instanceId: 'sc-1',
      sessionKey: 'codex-thread:thr-eph-secret',
      bindingPatch: {
        ephemeral: true,
        threadId: 'thr-eph-secret',
        sessionKey: 'codex-thread:thr-eph-secret',
        keepMe: 'ok',
      },
    });
    store.reserveKeys({
      runId: persRunId,
      instanceId: 'sc-1',
      sessionKey: 'codex-thread:thr-pers-visible',
      bindingPatch: {
        ephemeral: false,
        threadId: 'thr-pers-visible',
        sessionKey: 'codex-thread:thr-pers-visible',
      },
    });

    const ephExtDetail = store.queryRunDetailView(ephRunId)!;
    assert.equal('threadId' in ephExtDetail.binding, false, '临时轮外部 detail 不得暴露 binding.threadId');
    assert.equal('sessionKey' in ephExtDetail.binding, false, '临时轮外部 detail 不得暴露 codex-thread: binding.sessionKey');
    assert.equal(ephExtDetail.binding['keepMe'], 'ok');
    assert.equal(ephExtDetail.sessionKey, null, '临时轮外部 detail 顶层 codex-thread: sessionKey 必须置 null');

    const ephIntDetail = store.queryRunDetailView(ephRunId, 'internal_gather')!;
    assert.equal(ephIntDetail.binding['threadId'], 'thr-eph-secret');
    assert.equal(ephIntDetail.sessionKey, 'codex-thread:thr-eph-secret');

    const persExtDetail = store.queryRunDetailView(persRunId)!;
    assert.equal(persExtDetail.binding['threadId'], 'thr-pers-visible');
    assert.equal(persExtDetail.sessionKey, 'codex-thread:thr-pers-visible');

    // --- C8-3: queryArtifactView 任意中文/Emoji offset 零 U+FFFD + postId 回查 source_run_id 成功与缺 source_run_id Fail-Closed ---
    const utf8Text = '你好世界😀测试中文边界';
    const utf8Bytes = Buffer.byteLength(utf8Text, 'utf8');
    const artDir = path.join(runsDir, persRunId);
    fs.mkdirSync(artDir, { recursive: true });
    const artPath = path.join(artDir, 'report.md');
    fs.writeFileSync(artPath, utf8Text, 'utf8');

    const settledArt = store.settleRunAndAdvanceWithSavepoint({
      runId: persRunId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: artPath },
      delivery: { payload: { summary: 'utf8 delivery', reportPath: artPath } },
    });
    assert.ok(settledArt.deliveryPostId);

    // 遍历每个字节偏移（0..utf8Bytes），磁盘分窗与 readFileBytes 回调均严禁出现 U+FFFD
    for (let off = 0; off <= utf8Bytes; off += 1) {
      const diskPage = store.queryArtifactView({
        runId: persRunId,
        kind: 'report',
        offset: off,
        limit: 4,
        runsDir,
      });
      assert.equal(diskPage.content?.includes('\uFFFD'), false, `磁盘读取 offset=${off} 产生 U+FFFD`);
      assert.ok((diskPage.offset ?? 0) >= off || off === utf8Bytes);

      const memPage = store.queryArtifactView({
        runId: persRunId,
        kind: 'report',
        offset: off,
        limit: 4,
        runsDir,
        readFileBytes: (p) => fs.readFileSync(p),
      });
      assert.equal(memPage.content?.includes('\uFFFD'), false, `回调读取 offset=${off} 产生 U+FFFD`);
      assert.equal(memPage.content, diskPage.content);
      assert.equal(memPage.offset, diskPage.offset);
      assert.equal(memPage.nextOffset, diskPage.nextOffset);
    }

    // postId -> source_run_id 成功路径
    const byPost = store.queryArtifactView({
      postId: settledArt.deliveryPostId,
      kind: 'report',
      runsDir,
    });
    assert.equal(byPost.runId, persRunId);
    assert.equal(byPost.postId, settledArt.deliveryPostId);
    assert.equal(byPost.content, utf8Text);

    // 缺少 source_run_id 的帖子（如无归属 Run 的控制/征询帖携带伪造 reportPath）必须 Fail-Closed
    assert.throws(
      () =>
        store.queryArtifactView({
          postId: ephCase.solicitPostId!,
          kind: 'report',
          runsDir,
        }),
      (err: unknown) => err instanceof ContractError,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
