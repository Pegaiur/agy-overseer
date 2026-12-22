// tests/integration/case/settlement-binding.test.mjs — 集成回归测试：
// 1) started -> recover() -> reconcile（TD-P0-1）：started 原子落账 binding/turnId/observed 并清 pendingThreadId；
// 2) 单事务结算绑定（TD-P1-6）：preStartBlocked 不标 send_state='bound'，模型重路由/显式 null 清空落账且冲突不吞错；
// 3) 真实 case-engine -> createAgyAcp（mock spawn）端到端 imagePaths 图片块贯通与 invalid_image 阻断（TD-P0-8）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError, throwsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpConfigServer, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };
const ROOT_ACTOR = Object.freeze({ subject: 'app-root:conv-sb-1', conversationId: 'conv-sb-1', projectIds: ['proj-1'] });

test('1. TD-P0-1：started 原子落账 binding/turnId/observed 并清 pendingThreadId，崩溃 recover() 后 reconcile 携带真实 turnId', async (t) => {
  const startedGate = createGate();
  const holdTurn = createGate();
  const reconcileCalls = [];

  const h = createServiceHarness(t, {
    prefix: 'ovsr-started-reconcile-',
    instanceId: 'inst-crash-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, ctx, { finish }) => {
          await ctx.record({
            type: 'reserve_keys',
            binding: { sessionMode: 'persistent', pendingThreadId: 'thr-persist-rec-1' },
          });
          await ctx.record({
            type: 'bound',
            binding: { threadId: 'thr-persist-rec-1', model: 'gpt-5', reasoningEffort: 'high' },
          });
          await ctx.record({
            type: 'started',
            binding: {
              threadId: 'thr-persist-rec-1',
              turnId: 'turn-real-7788',
              model: 'gpt-5',
              reasoningEffort: 'high',
              observed: { model: 'gpt-5', effort: 'high' },
            },
            activityText: 'GPT 正在深度思考…',
          });
          startedGate.enter();
          const res = await holdTurn.hold();
          finish(res);
        },
        reconcileRun: async (args) => {
          reconcileCalls.push(args);
          return {
            runId: args.runId,
            threadId: args.threadId,
            turnId: args.turnId,
            observedStatus: args.turnId ? 'completed' : 'turn_unbound',
            hasFinalReply: Boolean(args.turnId),
            preview: '已核实真实轮次终稿',
            replyExcerpt: '已核实真实轮次终稿',
            replyTruncated: false,
            message: 'ok',
          };
        },
      },
    },
  });
  h.registerBeforeDispose(() => holdTurn.release({ status: 'cancelled', reason: 'cleanup' }));

  const disp = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: {
      requestId: 'req-started-rec-1',
      projectId: 'proj-1',
      profile: 'gpt-expert',
      ephemeral: false,
      prompt: '模拟 started 后崩溃对账',
    },
  });
  assert.equal(disp.ok, true);
  await startedGate.entered;

  // 验证 started 已原子写入 binding.turnId、runs.turn_id、execution.observed 并清理 pendingThreadId
  const beforeCrash = h.store.getRun(disp.data.runId, { viewer: 'internal_gather' });
  assert.equal(beforeCrash.status, 'running');
  assert.equal(beforeCrash.turnId, 'turn-real-7788');
  assert.equal(beforeCrash.binding.turnId, 'turn-real-7788');
  assert.equal(beforeCrash.binding.pendingThreadId, undefined);
  assert.equal(beforeCrash.execution.observed?.model, 'gpt-5');
  assert.equal(beforeCrash.execution.observed?.effort, 'high');

  // 模拟 Sidecar 崩溃重启 recover()
  const recInfo = h.engine.recover({ instanceId: 'inst-crash-2' });
  assert.equal(recInfo.recoveredRunCount, 1);
  const afterCrash = h.store.getRun(disp.data.runId, { viewer: 'internal_gather' });
  assert.equal(afterCrash.status, 'unknown');
  assert.equal(afterCrash.reason, 'handle_lost');
  assert.equal(afterCrash.turnId, 'turn-real-7788');
  assert.equal(afterCrash.binding.turnId, 'turn-real-7788');

  // reconcile 必须携带真实 turnId，绝不退化为 turn_unbound
  const recRes = await h.call({
    actor: ROOT_ACTOR,
    op: 'query',
    input: { view: 'reconcile', runId: disp.data.runId },
  });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.data.observedStatus, 'completed');
  assert.equal(recRes.data.turnId, 'turn-real-7788');
  assert.equal(reconcileCalls.length, 1);
  assert.equal(reconcileCalls[0].threadId, 'thr-persist-rec-1');
  assert.equal(reconcileCalls[0].turnId, 'turn-real-7788');

  // 放行旧实例挂起句柄（旧实例迟到回调会被 STALE_CONTROL 拒绝，不影响已恢复状态）
  holdTurn.release({ status: 'completed', reportText: 'late' });
  await h.assertIdle();
});

test('2. TD-P1-6：单事务结算绑定严禁 preStartBlocked 标 bound、支持模型重路由与显式 null 清空且冲突不吞错', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-settle-binding-');
  const otherHold = createGate();
  const otherBound = createGate();
  let mode = 'hold_other';

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          if (mode === 'hold_other') {
            await ctx.beforeSend({ threadId: 'thr-busy-shared' });
            otherBound.enter();
            await otherHold.hold();
            finish({ status: 'completed', reportText: 'other done' });
            return;
          }
          if (mode === 'pre_start_blocked') {
            // 未调用 ctx.beforeSend / ctx.record('bound')，启前即因外部线程忙被阻断并携带 binding.threadId
            finish({
              status: 'blocked',
              reason: 'busy',
              preStartBlocked: true,
              activityText: '目标线程正忙，未发送消息',
              binding: { threadId: 'thr-busy-shared', observed: { approvalPolicy: 'on-request' } },
            });
            return;
          }
          // 正常完成：先以旧模型绑定，结算时经单事务重路由更新 model 并显式置空 reasoningEffort / observed.effort
          await ctx.beforeSend({
            threadId: 'thr-reroute-1',
            model: 'gpt-5-pro',
            reasoningEffort: 'xhigh',
            observed: { model: 'gpt-5-pro', effort: 'xhigh' },
          });
          finish({
            status: 'completed',
            reason: 'completed',
            binding: {
              threadId: 'thr-reroute-1',
              turnId: 'turn-reroute-9',
              model: 'gpt-5-mini',
              reasoningEffort: null,
              observed: { model: 'gpt-5-mini', effort: null },
            },
            result: { warnings: ['model_rerouted'] },
            reportText: '模型重路由完成',
          });
        },
      }),
    ],
  });
  t.after(() => otherHold.release());

  // 2a. 先由另一运行占用 thr-busy-shared，使 preStartBlocked 携带冲突 threadId 结算
  const otherCase = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-sb-other',
      template: 'single',
      ephemeral: false,
      brief: '占住目标线程',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  await otherBound.entered;

  mode = 'pre_start_blocked';
  const blockedCase = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-sb-prestart',
      template: 'single',
      ephemeral: false,
      brief: '启前被阻断',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  // 等待 blockedCase 的单个 Run 结算完成（otherCase 仍在挂起，不能等全引擎 idle）
  const blockedRunId = blockedCase.receipt.runId;
  for (let i = 0; i < 100; i += 1) {
    if (h.store.getRun(blockedRunId, { viewer: 'internal_gather' }).status === 'blocked') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const blockedRun = h.store.getRun(blockedRunId, { viewer: 'internal_gather' });
  const blockedCaseAfter = h.store.getCase(blockedCase.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(blockedRun.status, 'blocked');
  assert.equal(blockedRun.sendState, 'none', 'preStartBlocked 严禁误标 send_state=bound');
  assert.equal(blockedRun.binding.threadId, 'thr-busy-shared');
  assert.equal(blockedRun.execution.observed?.approvalPolicy, 'on-request');
  assert.equal(blockedRun.sessionKey, null, 'preStartBlocked 严禁抢占或写入冲突 session_key');
  assert.equal(blockedCaseAfter.members[0].sessionKey, undefined, 'preStartBlocked 严禁污染 member.sessionKey');
  assert.equal(blockedRun.result?.bindingWarning, undefined, '不再存在独立事务吞错 bindingWarning');
  assert.equal(blockedCaseAfter.remainingRuns, 1, 'preStartBlocked 应退回预算');

  // 2b. 结算期单事务更新模型重路由（覆写非空 model）与显式 null 清空 reasoningEffort / observed.effort
  mode = 'reroute';
  const rerouteCase = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-sb-reroute',
      template: 'single',
      ephemeral: false,
      brief: '验证重路由单事务更新',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  const rerouteRunId = rerouteCase.receipt.runId;
  for (let i = 0; i < 100; i += 1) {
    if (h.store.getRun(rerouteRunId, { viewer: 'internal_gather' }).status === 'completed') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const rerouteRun = h.store.getRun(rerouteRunId, { viewer: 'internal_gather' });
  assert.equal(rerouteRun.turnId, 'turn-reroute-9');
  assert.equal(rerouteRun.binding.model, 'gpt-5-mini');
  assert.equal(rerouteRun.binding.reasoningEffort, null);
  assert.equal(rerouteRun.binding.observed?.model, 'gpt-5-mini');
  assert.equal(rerouteRun.binding.observed?.effort, null);
  assert.equal(rerouteRun.execution.observed?.model, 'gpt-5-mini');
  assert.equal(rerouteRun.execution.observed?.effort, null);
  assert.equal(rerouteRun.result?.bindingWarning, undefined);

  // 2c. 结算期写账键冲突（非 preStartBlocked）必须真实抛 BUSY，绝不静默吞错
  const conflictCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-sb-conflict-throw',
      template: 'single',
      ephemeral: false,
      brief: '结算冲突不吞错',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'proj-1', root: projectDir },
  });
  throwsContractError(
    () =>
      h.store.commitRunSettlementAndAdvance({
        runId: conflictCase.receipt.runId,
        status: 'unknown',
        reason: 'connection_lost',
        bindingPatch: { threadId: 'thr-busy-shared', turnId: 'turn-conflict' },
      }),
    ERROR_CODES.BUSY,
  );
  // 事务必须完整回滚：Run 保持 starting 未落盘半截状态
  assert.equal(h.store.getRun(conflictCase.receipt.runId, { viewer: 'internal_gather' }).status, 'starting');

  otherHold.release();
  await h.assertIdle();
  assert.equal(h.store.getCase(otherCase.receipt.caseId).state, 'closed');
});

test('3. TD-P0-8：真实 case-engine -> createAgyAcp（mock spawn）贯通 imagePaths 图片块并阻断 invalid_image', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-acp-img-proj-');
  const tmpDir = withTempDir(t, 'ovsr-acp-img-tmp-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  const relImg = path.join('assets', 'sample.png');
  fs.mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, relImg), PNG_BYTES);

  const receivedPrompts = [];
  const worktrees = createWorktreeManager({
    baseTempDir: tmpDir,
    runsDir,
    execGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });

  let clockFn = () => 1_700_000_000_000;
  const agyDriver = createAgyAcp({
    worktrees,
    clock: () => clockFn(),
    resolveExe: () => 'fake-agy.exe',
    spawnProcess: () => {
      const server = createAcpConfigServer({
        onPrompt(msg, io) {
          receivedPrompts.push(msg.params?.prompt);
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已分析所附截图。' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      });
      return createFakeAcpProcess(server.handler, {
        exe: 'fake-agy.exe',
        autoEndOnStdinClose: true,
      });
    },
    rpcTimeoutMs: 500,
    cancelGraceMs: 100,
    closeGraceMs: 100,
    totalStopBudgetMs: 500,
  });

  const h = createEngineHarness(t, {
    worktreeManager: worktrees,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [{ id: 'agy-acp', start: agyDriver.start }],
  });
  clockFn = () => h.clock.now();

  // 3a. 合法相对路径 imagePaths：session/prompt 必须收到真实 image 块
  const okStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-img-ok',
      template: 'single',
      brief: '请看截图并说明问题',
      projectPath: projectDir,
      imagePaths: [relImg],
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const okRun = h.store.getRun(okStart.receipt.runId, { viewer: 'internal_gather' });
  assert.equal(okRun.status, 'completed', `okRun=${JSON.stringify({ status: okRun.status, reason: okRun.reason, activityText: okRun.activityText, result: okRun.result })}`);
  assert.equal(receivedPrompts.length, 1);
  const imgBlocks = (receivedPrompts[0] || []).filter((b) => b?.type === 'image');
  assert.equal(imgBlocks.length, 1, 'session/prompt 必须收到 1 个真实图片块');
  assert.equal(imgBlocks[0].mimeType, 'image/png');
  assert.equal(imgBlocks[0].data, PNG_BYTES.toString('base64'));

  // 3b. 非法/不存在图片路径：必须阻断返回 blocked / invalid_image，绝不静默丢图返 completed
  const badStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-img-bad',
      template: 'single',
      brief: '不存在的截图',
      projectPath: projectDir,
      imagePaths: ['assets/does-not-exist.png'],
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const badRun = h.store.getRun(badStart.receipt.runId, { viewer: 'internal_gather' });
  assert.equal(badRun.status, 'blocked');
  assert.equal(badRun.reason, 'invalid_image');
  assert.equal(receivedPrompts.length, 1, '非法图片必须在 session/prompt 发送前阻断');
});

test('4. Store 直建未传 initialRuns 时按 compileCasePlan 首轮选人分配 threadId 锁键（无误报 BUSY）', (t) => {
  const projectDir = withTempDir(t, 'ovsr-store-plan-lock-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [],
  });

  // 4a. review_loop：Codex 作者 + Codex 只读顾问 + AGY 评审者，传 threadId 不得对顾问加锁报 BUSY
  const rlAdvisor = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-store-rl-advisor',
      template: 'review_loop',
      independentReview: false,
      threadId: 'thr-store-rl-adv',
      projectPath: projectDir,
      brief: 'Codex 作者 + Codex 顾问',
      members: [
        { id: 'author', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'adv', profile: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read' },
        { id: 'rev', profile: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'proj-store', root: projectDir },
  });
  const rlAdvCase = h.store.getCase(rlAdvisor.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(rlAdvCase.members.find((m) => m.id === 'author').sessionKey, 'codex-thread:thr-store-rl-adv');
  assert.equal(rlAdvCase.members.find((m) => m.id === 'adv').sessionKey, undefined, '非首轮顾问不得占线程锁');
  assert.equal(rlAdvCase.members.find((m) => m.id === 'rev').sessionKey, undefined);

  // 4b. review_loop：两名 Codex 作者 + 评审者，仅首轮 lead 作者占线程锁
  const rlTwoAuthors = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-store-rl-2authors',
      template: 'review_loop',
      independentReview: false,
      threadId: 'thr-store-rl-2a',
      projectPath: projectDir,
      brief: '双 Codex 作者',
      members: [
        { id: 'a1', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'a2', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
        { id: 'rev', profile: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'proj-store', root: projectDir },
  });
  const rl2aCase = h.store.getCase(rlTwoAuthors.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(rl2aCase.members.find((m) => m.id === 'a1').sessionKey, 'codex-thread:thr-store-rl-2a');
  assert.equal(rl2aCase.members.find((m) => m.id === 'a2').sessionKey, undefined, '非 lead 第二作者不得占线程锁');

  // 4c. sequential 沙龙：两名 Codex 参与者，仅首轮第 1 席占线程锁
  const seqSalon = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-store-salon-seq',
      template: 'salon',
      startMode: 'sequential',
      threadId: 'thr-store-salon-seq',
      projectPath: projectDir,
      brief: '双 Codex 顺序沙龙',
      members: [
        { id: 'p1', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        { id: 'p2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'proj-store', root: projectDir },
  });
  const salonCase = h.store.getCase(seqSalon.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(salonCase.members.find((m) => m.id === 'p1').sessionKey, 'codex-thread:thr-store-salon-seq');
  assert.equal(salonCase.members.find((m) => m.id === 'p2').sessionKey, undefined, '非首轮第 2 席不得占线程锁');
});

test('5. 临时轮（input.ephemeral=true）started.binding 省略 ephemeral 时不派生锁键、不阻塞同键新案且看板不漏 sessionKey', (t) => {
  const projectDir = withTempDir(t, 'ovsr-eph-lock-sync-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [],
  });

  // 建默认临时 single Codex 案（落库即固化 input.ephemeral=true）
  const ephCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-eph-noflag-1',
      template: 'single',
      projectPath: projectDir,
      brief: '临时轮缺 binding.ephemeral 回归',
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'proj-eph', root: projectDir },
  });
  const ephRunId = ephCase.receipt.runId;
  const ephCaseId = ephCase.receipt.caseId;

  // 直接回放 started 事件：binding 携带 threadId 但省略 ephemeral 字段
  const afterStarted = h.store.applyRunEvent({
    runId: ephRunId,
    instanceId: h.storeHarness.instanceId,
    event: {
      type: 'started',
      binding: { threadId: 'thr-eph-omitted-flag', turnId: 'turn-eph-1' },
    },
  });
  assert.equal(afterStarted.sessionKey, null, '临时轮严禁从 binding.threadId 派生 session_key');
  const internalCase = h.store.getCase(ephCaseId, { viewer: 'internal_gather' });
  assert.equal(internalCase.members[0].sessionKey, undefined, '临时轮严禁污染成员名册 sessionKey');

  // 看板详情（按 runId 与按 caseId）均不暴露 threadId 与 codex-thread sessionKey
  const runDetail = h.store.getBoardDetail({ runId: ephRunId });
  assert.equal(runDetail.hasScene, false);
  assert.equal(runDetail.ephemeral, true);
  assert.equal(runDetail.threadId, undefined);
  assert.equal(runDetail.binding?.threadId, undefined);
  assert.equal(runDetail.sessionKey, null);

  const caseDetail = h.store.getBoardDetail({ caseId: ephCaseId });
  assert.equal(caseDetail.runs[0].ephemeral, true);
  assert.equal(caseDetail.runs[0].threadId, undefined);
  assert.equal(caseDetail.runs[0].binding?.threadId, undefined);
  assert.equal(caseDetail.runs[0].sessionKey, null);

  // 同 threadId 的新持久委托在临时轮仍活跃时必须可建案（零 BUSY 误伤）
  const persistCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-persist-same-tid',
      template: 'single',
      threadId: 'thr-eph-omitted-flag',
      ephemeral: false,
      projectPath: projectDir,
      brief: '同线程持久案不被活跃临时轮阻塞',
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'proj-eph', root: projectDir },
  });
  assert.equal(persistCase.receipt.accepted, true);
  h.store.settleRun({ runId: persistCase.receipt.runId, instanceId: h.storeHarness.instanceId, status: 'completed' });
  h.store.controlCase({
    input: { action: 'close', requestId: 'req-close-persist-1', caseId: persistCase.receipt.caseId, expectedRevision: 1 },
  });

  // 临时轮终结但所属委托未关闭时（open case runs 锁查询），同 threadId 新持久案仍不得误报 BUSY
  h.store.settleRun({
    runId: ephRunId,
    instanceId: h.storeHarness.instanceId,
    status: 'completed',
    bindingPatch: { threadId: 'thr-eph-omitted-flag', turnId: 'turn-eph-1' },
  });
  const persistCase2 = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-persist-same-tid-2',
      template: 'single',
      threadId: 'thr-eph-omitted-flag',
      ephemeral: false,
      projectPath: projectDir,
      brief: '同线程持久案不被未闭临时委托历史轮阻塞',
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'proj-eph', root: projectDir },
  });
  assert.equal(persistCase2.receipt.accepted, true);
});

test('6. R3 回归：多席 Codex 顺序沙龙仅首席继承 config.threadId（双轮模拟 RPC 零串线）且引擎/Store 建案同键冲突一致返 BUSY', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-codex-owner-r3-');
  const threads = new Map([['thr-seq-owner-T', { turns: [] }]]);
  let freshSeq = 0;
  let turnSeq = 0;
  const rawCodex = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => {
      let activeTid = null;
      return createCodexRpcMock({
        initialize: {},
        'project/list': { data: [] },
        'thread/name/set': {},
        'thread/start': (params) => {
          freshSeq += 1;
          activeTid = `thr-seq-fresh-${freshSeq}`;
          threads.set(activeTid, { turns: [] });
          return { thread: { id: activeTid, ephemeral: params.ephemeral === true } };
        },
        'thread/read': (params) => {
          const rec = threads.get(params.threadId);
          return {
            thread: {
              id: params.threadId,
              status: 'idle',
              turns: rec
                ? rec.turns.map((x) => ({
                    id: x.id,
                    status: 'completed',
                    items: [{ id: `a-${x.id}`, type: 'agentMessage', phase: 'final_answer', text: x.text }],
                  }))
                : [],
            },
          };
        },
        'thread/resume': (params) => {
          activeTid = params.threadId;
          if (!threads.has(activeTid)) threads.set(activeTid, { turns: [] });
          return { thread: { id: activeTid, status: 'idle' } };
        },
        'turn/start': (params, io) => {
          turnSeq += 1;
          const emittedTurnId = `turn-seq-${turnSeq}`;
          const reply = `reply-${emittedTurnId}`;
          threads.get(activeTid).turns.push({ id: emittedTurnId, text: reply });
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
    },
  });
  const caps = { direct: true, worktree: false, read: true, write: true, images: true, inlinePeer: false };
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      { id: 'codex-gpt', capabilities: caps, probe: async () => ({ available: true, capabilities: caps }), start: (s, c) => rawCodex.start(s, c) },
      createFakeDriver({ id: 'agy-acp' }),
    ],
  });

  // 6a. 两名 Codex 成员的 sequential 沙龙指定 threadId=thr-seq-owner-T，运行 2 轮全部 completed 且各自持有独立线程
  const salonRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r3-seq-salon-2r',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      maxRounds: 2,
      maxRuns: 6,
      threadId: 'thr-seq-owner-T',
      projectPath: projectDir,
      brief: '双 Codex 顺序沙龙线程归属隔离',
      members: [
        { id: 'p1', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        { id: 'p2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const salonCase = h.store.getCase(salonRes.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(salonCase.exit.reason, 'max_rounds_reached');
  assert.equal(salonCase.runs.length, 4);
  assert.ok(salonCase.runs.every((r) => r.status === 'completed'), '2 轮 4 次运行必须全部 completed（无 external_thread_activity）');
  const p1Runs = salonCase.runs.filter((r) => r.memberId === 'p1');
  const p2Runs = salonCase.runs.filter((r) => r.memberId === 'p2');
  assert.deepEqual(p1Runs.map((r) => r.binding?.threadId), ['thr-seq-owner-T', 'thr-seq-owner-T']);
  assert.deepEqual(p2Runs.map((r) => r.binding?.threadId), ['thr-seq-fresh-1', 'thr-seq-fresh-1']);
  assert.equal(salonCase.members.find((m) => m.id === 'p1').sessionKey, 'codex-thread:thr-seq-owner-T');
  assert.equal(salonCase.members.find((m) => m.id === 'p2').sessionKey, 'codex-thread:thr-seq-fresh-1');

  // 6b. 作者消费 threadId=T 且另一成员显式声明同名锁键：Store 直建与引擎建案均一致返 BUSY 且零重复键入库
  const dupInput = (requestId) => ({
    action: 'start',
    requestId,
    template: 'review_loop',
    independentReview: false,
    threadId: 'thr-dup-conflict-T',
    projectPath: projectDir,
    brief: '重复线程锁键冲突一致性',
    members: [
      { id: 'author', profile: 'gpt-expert', role: 'author', purpose: 'implement', access: 'write' },
      { id: 'adv', profile: 'gpt-expert', role: 'advisor', purpose: 'research', access: 'read', sessionKey: 'thr-dup-conflict-T' },
      { id: 'rev', profile: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
    ],
  });
  throwsContractError(
    () => h.store.startCase({ input: dupInput('req-r3-dup-store'), project: { projectId: 'proj-r3', root: projectDir } }),
    ERROR_CODES.BUSY,
  );
  await rejectsContractError(
    () => h.startCase({ input: dupInput('req-r3-dup-engine') }),
    ERROR_CODES.BUSY,
  );
});
