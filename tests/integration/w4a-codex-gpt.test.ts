// tests/integration/w4a-codex-gpt.test.ts — Wave 4A codex-gpt 驱动全离线可控集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  CODEX_APP_SERVER_ARGS,
  archiveCodexThread,
  createCodexGptDriver,
  matchDesktopProject,
  reconcileCodexRun,
} from '@ovsr/drivers';
import { getEnvCaseInsensitive } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCodexSpawnSpec(scenario: Record<string, unknown>, dir: string) {
  const scenarioPath = path.join(dir, `codex-scenario-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), 'utf8');
  return {
    buildSpawnSpec: ({
      defaultArgs,
      env,
    }: {
      readonly defaultCommand: string;
      readonly defaultArgs: readonly string[];
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly mode: 'main' | 'readback';
    }) => {
      assert.deepEqual(defaultArgs, CODEX_APP_SERVER_ARGS);
      return {
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: {
          ...env,
          OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath,
        },
      };
    },
  };
}

function baseContext(overrides: Partial<DriverStartContextPort> = {}): DriverStartContextPort {
  return {
    runId: 'run-codex-1',
    instanceId: 'inst-1',
    caseId: 'case-codex-1',
    segment: 1,
    memberId: 'm1',
    role: 'gpt',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    brief: '请审查变更',
    ephemeralTriState: 'persistent',
    ...overrides,
  };
}

test('codex-gpt 严格 6 步投递序：beforeSend 无 turnId、started 仅凭 RPC 响应确权、11 保留键过滤与环境清洗', async () => {
  const dir = withTempDir('ovsr-w4a-codex-order-');
  const runsDir = path.join(dir, 'runs');
  const logPath = path.join(dir, 'codex-log.json');
  try {
    const events: string[] = [];
    let boundSnap: Record<string, unknown> | null = null;
    let beforeSendSnap: Record<string, unknown> | null = null;
    let startedSnap: Record<string, unknown> | null = null;

    // 预置上游报告以验证 deliveredSourceRunId/Mode 仅在 onStarted 后出现
    const srcRunDir = path.join(runsDir, 'run-src-1');
    fs.mkdirSync(srcRunDir, { recursive: true });
    fs.writeFileSync(path.join(srcRunDir, 'report.md'), '上游完整报告正文', 'utf8');

    const driver = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath,
          startThreadId: 'thr-real-1',
          turnStartId: 'turn-rpc-confirmed',
          emitTurnStartedBeforeRpcResponse: true,
          emitEarlyTurnStartedId: 'turn-notif-fake',
          agentItems: [
            { id: 'a1', type: 'agentMessage', phase: 'commentary', text: '思考过程' },
            { id: 'a2', type: 'agentMessage', phase: 'final_answer', text: '旧版本草稿' },
            { id: 'a2', type: 'agentMessage', phase: 'final_answer', text: '最终审查结论' },
          ],
        },
        dir,
      ),
      resolveSourceRun: (id) =>
        id === 'run-src-1'
          ? {
              runId: 'run-src-1',
              status: 'completed',
              checkoutRoot: dir,
              reportPath: path.join(srcRunDir, 'report.md'),
              runsDir,
            }
          : null,
      baseEnv: {
        PATH: getEnvCaseInsensitive(process.env, 'PATH') ?? '',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
        PLUGIN_DATA: 'secret-plugin-data',
        KEEP_ME: 'ok-val',
      },
    });

    const handle = await driver.start(
      baseContext({
        cwd: dir,
        runsDir,
        sourceRunId: 'run-src-1',
        sourceMode: 'default',
        threadTitle: 'W4A 审查线程',
        sessionKey: 'codex-thread:explicit',
        model: 'gpt-5-codex',
        thoughtLevel: 'high',
        sessionMeta: {
          customNote: 'keep-me',
          omitMe: undefined,
          // 全部 11 保留键均必须被过滤，绝不得污染 binding
          sessionKey: 'evil-key',
          threadId: 'evil-thr',
          turnId: 'evil-turn',
          ephemeral: true,
          requested: 'evil',
          observed: 'evil',
          model: 'evil-model',
          reasoningEffort: 'evil-effort',
          desktopProjectId: 'evil-proj',
          deliveredSourceRunId: 'evil-src',
          deliveredSourceMode: 'changes',
        },
        hooks: {
          onBound(b) {
            events.push('bound');
            boundSnap = { ...b };
          },
          onBeforeSend(p) {
            events.push('beforeSend');
            beforeSendSnap = { ...(p?.binding ?? {}) };
          },
          onStarted(p) {
            events.push('started');
            startedSnap = { ...(p?.binding ?? {}) };
          },
        },
      }),
    );

    assert.equal(handle.capabilities.stop, 'external');
    assert.equal(await handle.stop('user_stop'), null, 'external stop 不伪造停稳');

    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reportText, '最终审查结论');
    assert.deepEqual(events, ['bound', 'beforeSend', 'started']);

    // ① bound / ② beforeSend 无 turnId、无 deliveredSource*，透传 customNote 并严格过滤 11 保留键
    assert.equal(boundSnap!['threadId'], 'thr-real-1');
    assert.equal(boundSnap!['customNote'], 'keep-me');
    assert.equal('omitMe' in boundSnap!, false);
    assert.equal('turnId' in boundSnap!, false);
    assert.equal('deliveredSourceRunId' in boundSnap!, false);
    assert.equal('turnId' in beforeSendSnap!, false);
    assert.equal('deliveredSourceRunId' in beforeSendSnap!, false);

    // ⑤ started 仅凭 RPC 响应确权 turnId，并仅此时携带 deliveredSourceRunId/Mode
    assert.equal(startedSnap!['turnId'], 'turn-rpc-confirmed');
    assert.equal(startedSnap!['deliveredSourceRunId'], 'run-src-1');
    assert.equal(startedSnap!['deliveredSourceMode'], 'default');

    // 验证产物写盘、证据与进程环境清洗
    const reportFile = path.join(runsDir, 'run-codex-1', 'report.md');
    assert.equal(fs.readFileSync(reportFile, 'utf8'), '最终审查结论');
    const evidence = (outcome.result?.['evidence'] as Array<{ uri?: string }>) ?? [];
    assert.ok(evidence.some((e) => e.uri === 'codex://threads/thr-real-1'));

    const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as {
      argv: string[];
      envSample: Record<string, string | undefined>;
      methods: string[];
    };
    assert.equal(log.envSample['AGY_OVERSEER_WORKER_ROLE'], 'gpt');
    assert.equal(log.envSample['ANTIGRAVITY_CSRF_TOKEN'], undefined);
    assert.equal(log.envSample['PLUGIN_DATA'], undefined);
    assert.equal(log.envSample['KEEP_ME'], 'ok-val');
    assert.equal(log.methods.includes('mcpServerStatus/list'), false);
    assert.ok(log.methods.indexOf('initialize') < log.methods.indexOf('initialized'));
    assert.ok(log.methods.indexOf('thread/start') < log.methods.indexOf('thread/name/set'));
    assert.ok(log.methods.indexOf('thread/read') < log.methods.indexOf('turn/start'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt checkThreadContinuity 遇 external_thread_activity 返 preStartBlocked:true 且禁开新线程', async () => {
  const dir = withTempDir('ovsr-w4a-codex-cont-');
  const log1 = path.join(dir, 'log1.json');
  const log2 = path.join(dir, 'log2.json');
  try {
    // 1. expectedLastTurnId 不匹配
    const d1 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: log1,
          readTurns: [{ id: 'turn-external-99', status: 'completed' }],
        },
        dir,
      ),
    });
    const h1 = await d1.start(
      baseContext({
        cwd: dir,
        threadId: 'thr-existing',
        expectedLastTurnId: 'turn-expected-1',
      }),
    );
    const out1 = await h1.wait();
    assert.equal(out1.status, 'blocked');
    assert.equal(out1.reason, 'external_thread_activity');
    assert.equal(out1.preStartBlocked, true);
    const rec1 = JSON.parse(fs.readFileSync(log1, 'utf8')) as { methods: string[] };
    assert.equal(rec1.methods.includes('thread/start'), false, '连续性失败严禁静默新开线程');
    assert.equal(rec1.methods.includes('turn/start'), false);

    // 2. expectEmptyThreadHistory:true 缺少 turns 数组 -> 不能证明为空 -> external_thread_activity
    const d2 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: log2,
          readTurns: 'omit_turns',
        },
        dir,
      ),
    });
    const h2 = await d2.start(
      baseContext({
        cwd: dir,
        threadId: 'thr-empty-check',
        expectEmptyThreadHistory: true,
      }),
    );
    const out2 = await h2.wait();
    assert.equal(out2.status, 'blocked');
    assert.equal(out2.reason, 'external_thread_activity');
    assert.equal(out2.preStartBlocked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt 临时模式边界：ephemeral_unsupported 拒发 turn/start 保留真实 threadId；正常临时省略 codex:// 证据', async () => {
  const dir = withTempDir('ovsr-w4a-codex-eph-');
  const logUnsup = path.join(dir, 'unsup.json');
  const logOk = path.join(dir, 'ok.json');
  try {
    // 服务端显式回 ephemeral:false -> failed/ephemeral_unsupported，不发 turn/start，保留 binding.ephemeral:false 与真实 threadId
    const d1 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logUnsup,
          startThreadId: 'thr-not-ephemeral',
          startEphemeralResponse: false,
        },
        dir,
      ),
    });
    const out1 = await (
      await d1.start(baseContext({ cwd: dir, ephemeral: true, ephemeralTriState: 'ephemeral' }))
    ).wait();
    assert.equal(out1.status, 'failed');
    assert.equal(out1.reason, 'ephemeral_unsupported');
    assert.equal(out1.bindingPatch?.['ephemeral'], false);
    assert.equal(out1.bindingPatch?.['threadId'], 'thr-not-ephemeral');
    const rec1 = JSON.parse(fs.readFileSync(logUnsup, 'utf8')) as { methods: string[] };
    assert.equal(rec1.methods.includes('turn/start'), false);

    // 正常临时线程（服务端省略 ephemeral 字段不误杀）：跳过 project/list 与 thread/name/set，省略 codex:// 证据
    const d2 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logOk,
          startThreadId: 'thr-eph-ok',
          startEphemeralResponse: 'omit',
        },
        dir,
      ),
    });
    const out2 = await (
      await d2.start(baseContext({ cwd: dir, ephemeral: true, ephemeralTriState: 'ephemeral' }))
    ).wait();
    assert.equal(out2.status, 'completed');
    assert.equal(out2.bindingPatch?.['ephemeral'], true);
    assert.deepEqual(out2.result?.['evidence'], []);
    const rec2 = JSON.parse(fs.readFileSync(logOk, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    assert.equal(rec2.methods.includes('project/list'), false);
    assert.equal(rec2.methods.includes('thread/name/set'), false);
    assert.equal(rec2.methods.includes('thread/read'), true, '临时模式仍须执行投递前忙碌检查');
    assert.equal(
      rec2.paramsByMethod['thread/read']?.[0]?.['includeTurns'],
      false,
      '新建临时线程投递前 thread/read 须传 includeTurns:false，避免真实 Codex app-server 未物化 rollout 报错',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt model/rerouted、无头交互 -32000、未知请求 -32601、仅 commentary 拒充终稿与缺失 turnId', async () => {
  const dir = withTempDir('ovsr-w4a-codex-events-');
  const logEvents = path.join(dir, 'events.json');
  try {
    // 1. model/rerouted（清旧强度 null）+ human_steered + 无头交互 -32000 + 未知请求 -32601
    const d1 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logEvents,
          emitModelRerouted: { toModel: 'gpt-5-mini' },
          emitHumanSteered: true,
          emitInteractiveRequest: 'item/commandExecution/requestApproval',
          emitUnknownRequest: 'custom/unknown_rpc',
        },
        dir,
      ),
    });
    const out1 = await (await d1.start(baseContext({ cwd: dir }))).wait();
    assert.equal(out1.status, 'completed');
    assert.equal((out1.bindingPatch?.['observed'] as Record<string, unknown>)['model'], 'gpt-5-mini');
    assert.equal((out1.bindingPatch?.['observed'] as Record<string, unknown>)['effort'], null);
    const warnings = (out1.result?.['warnings'] as string[]) ?? [];
    assert.ok(warnings.includes('model_rerouted'));
    assert.ok(warnings.includes('human_steered'));
    assert.ok(warnings.some((w) => w.startsWith('interaction_unavailable:')));

    const rec = JSON.parse(fs.readFileSync(logEvents, 'utf8')) as {
      serverRequestResponses: Array<{ error?: { code?: number; message?: string } }>;
    };
    assert.equal(rec.serverRequestResponses[0]?.error?.code, -32000);
    assert.equal(rec.serverRequestResponses[0]?.error?.message, 'interaction_unavailable');
    assert.equal(rec.serverRequestResponses[1]?.error?.code, -32601);

    // 2. 仅 commentary 不算终稿 -> unknown/empty_output
    const d2 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          agentItems: [{ id: 'c1', type: 'agentMessage', phase: 'commentary', text: '仅思考无终稿' }],
          turnCompleteOutputText: '不应绕过 phase 过滤',
        },
        dir,
      ),
    });
    const out2 = await (await d2.start(baseContext({ cwd: dir, ephemeral: true }))).wait();
    assert.equal(out2.status, 'unknown');
    assert.equal(out2.reason, 'empty_output');

    // 3. turn/start RPC 响应缺少 turnId（即使 turn/started 通知携带 ID）-> unknown/missing_turn_id
    const d3 = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          turnStartId: 'omit',
          emitTurnStartedBeforeRpcResponse: true,
          emitEarlyTurnStartedId: 'turn-from-notif-only',
        },
        dir,
      ),
    });
    const out3 = await (await d3.start(baseContext({ cwd: dir }))).wait();
    assert.equal(out3.status, 'unknown');
    assert.equal(out3.reason, 'missing_turn_id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt 断线单次只读补读、reconcileCodexRun 单飞合并、turn_unbound 禁冒认与 archiveCodexThread', async () => {
  const dir = withTempDir('ovsr-w4a-codex-rec-');
  const counterDisconnect = path.join(dir, 'cnt-disc.txt');
  const counterReconcile = path.join(dir, 'cnt-rec.txt');
  try {
    // 1. 持久线程断线 -> 仅新开一次只读连接核目标轮并按实结算
    const dDisc = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          counterPath: counterDisconnect,
          disconnectAfterTurnStart: true,
          readbackTurns: [
            {
              id: 'turn-codex-1',
              status: 'completed',
              items: [{ id: 'f1', type: 'agentMessage', phase: 'final_answer', text: '断线补读恢复终稿' }],
            },
          ],
        },
        dir,
      ),
    });
    const outDisc = await (await dDisc.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outDisc.status, 'completed');
    assert.equal(outDisc.reportText, '断线补读恢复终稿');
    assert.equal(Number(fs.readFileSync(counterDisconnect, 'utf8').trim()), 2, '主连接 + 单次只读补读精确为 2 次');

    // 2. reconcileCodexRun：同 runId 并发单飞合并 + 4096 B UTF-8 安全截断
    const longChinese = '中'.repeat(2000); // 6000 UTF-8 bytes > 4096 B
    const singleFlightMap = new Map();
    const recOpts = {
      ...makeFakeCodexSpawnSpec(
        {
          counterPath: counterReconcile,
          delayReadMs: 60,
          readTurns: [
            {
              id: 'turn-target-1',
              status: 'completed',
              items: [{ id: 'r1', type: 'agentMessage', phase: 'final_answer', text: longChinese }],
            },
          ],
        },
        dir,
      ),
      singleFlightMap,
    };
    const [r1, r2] = await Promise.all([
      reconcileCodexRun(
        { runId: 'run-sf-1', cwd: dir, binding: { threadId: 'thr-sf-1', turnId: 'turn-target-1' } },
        recOpts,
      ),
      reconcileCodexRun(
        { runId: 'run-sf-1', cwd: dir, binding: { threadId: 'thr-sf-1', turnId: 'turn-target-1' } },
        recOpts,
      ),
    ]);
    assert.equal(r1.observedStatus, 'completed');
    assert.equal(r2.observedStatus, 'completed');
    assert.equal(r1.hasFinalReply, true);
    assert.equal(r1.replyTruncated, true);
    assert.ok(Buffer.byteLength(r1.replyExcerpt, 'utf8') <= 4096);
    assert.equal(Number(fs.readFileSync(counterReconcile, 'utf8').trim()), 1, '同 runId 并发对账必须单飞合并为 1 次连接');

    // 3. 缺 turnId 返回 turn_unbound，最新轮仅提示绝不冒认其回复
    const unbound = await reconcileCodexRun(
      { runId: 'run-unbound-1', cwd: dir, binding: { threadId: 'thr-sf-1' } },
      makeFakeCodexSpawnSpec(
        {
          readTurns: [
            {
              id: 'turn-latest-other',
              status: 'completed',
              items: [{ id: 'x1', type: 'agentMessage', text: '绝不可被冒认的回复' }],
            },
          ],
        },
        dir,
      ),
    );
    assert.equal(unbound.observedStatus, 'turn_unbound');
    assert.equal(unbound.hasFinalReply, false);
    assert.equal(unbound.replyExcerpt, '');
    assert.ok(unbound.message.includes('turn-latest-other'));

    // 4. 临时线程直接返回 thread_unbound；archiveCodexThread 独立工作
    const ephRec = await reconcileCodexRun({
      runId: 'run-eph-rec',
      binding: { threadId: 'thr-eph', ephemeral: true },
    });
    assert.equal(ephRec.observedStatus, 'thread_unbound');

    const arch = await archiveCodexThread('thr-archive-1', {
      cwd: dir,
      ...makeFakeCodexSpawnSpec({}, dir),
    });
    assert.equal(arch.ok, true);
    assert.equal(arch.threadId, 'thr-archive-1');

    // 5. 来源上下文阻断（checkout 不匹配）直接返回 blocked + preStartBlocked:true 且零连接
    const zeroCounter = path.join(dir, 'cnt-zero.txt');
    const dBlockedSrc = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({ counterPath: zeroCounter }, dir),
      resolveSourceRun: () => ({
        runId: 'run-other-checkout',
        status: 'completed',
        checkoutRoot: path.join(dir, 'different-checkout'),
      }),
    });
    const outBlockedSrc = await (
      await dBlockedSrc.start(baseContext({ cwd: dir, sourceRunId: 'run-other-checkout' }))
    ).wait();
    assert.equal(outBlockedSrc.status, 'blocked');
    assert.equal(outBlockedSrc.reason, 'source_checkout_mismatch');
    assert.equal(outBlockedSrc.preStartBlocked, true);
    assert.equal(fs.existsSync(zeroCounter), false, '来源阻断严禁拉起任何 Codex 子进程连接');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rework 回归：codex-gpt 完整投递记账、Windows 祖先匹配、抢占窗口、快退不丢终稿、发前取消、错误吸收与共享预算', async () => {
  const dir = withTempDir('ovsr-w4a-codex-rework-');
  try {
    // 1. Windows 最长祖先项目匹配（foldPathKey 统一 '/'）
    const matched = matchDesktopProject(
      [
        { id: 'p-root', rootPath: 'C:\\Dev' },
        { id: 'p-repo', rootPath: 'C:\\Dev\\Repo' },
      ],
      { cwd: 'c:\\dev\\repo\\packages\\app', platform: 'win32' },
    );
    assert.equal(matched?.id, 'p-repo');

    // 2. 临时线程服务端发完 turn/completed 立即退出（stdout/exit 竞态）绝不丢终稿，且 4 项投递记账仅在 onStarted 落账
    let boundSnap: Record<string, unknown> | null = null;
    let startedSnap: Record<string, unknown> | null = null;
    const dFast = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          exitImmediatelyAfterTurnCompleted: true,
          agentItems: [{ id: 'f1', type: 'agentMessage', phase: 'final_answer', text: '快退终稿完整保留' }],
        },
        dir,
      ),
    });
    const outFast = await (
      await dFast.start(
        baseContext({
          cwd: dir,
          ephemeral: true,
          ephemeralTriState: 'ephemeral',
          entryPaths: ['docs/specs/drivers.md'],
          pendingDeliveryMeta: { deliveredReplyPostIds: [101, 102] },
          sessionMeta: {
            deliveredReplyPostIds: [999],
            deliveredEntryPaths: ['evil.md'],
            keepField: 'ok',
          },
          hooks: {
            onBound(b) {
              boundSnap = { ...b };
            },
            onStarted(p) {
              startedSnap = { ...(p?.binding ?? {}) };
            },
          },
        }),
      )
    ).wait();
    assert.equal(outFast.status, 'completed');
    assert.equal(outFast.reportText, '快退终稿完整保留');
    assert.equal('deliveredReplyPostIds' in boundSnap!, false);
    assert.equal('deliveredEntryPaths' in boundSnap!, false);
    assert.deepEqual(startedSnap!['deliveredReplyPostIds'], [101, 102]);
    assert.deepEqual(startedSnap!['deliveredEntryPaths'], ['docs/specs/drivers.md']);

    // 3. 最终 assertCurrent() 异步等待期间收到外部 turn/started -> 复核拦截为 blocked/busy，绝不发 turn/start
    const preemptLog = path.join(dir, 'preempt.json');
    const dPreempt = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({ logPath: preemptLog, emitExternalTurnStartedAfterReadMs: 15 }, dir),
    });
    let assertCount = 0;
    const outPreempt = await (
      await dPreempt.start(
        baseContext({
          cwd: dir,
          hooks: {
            async assertCurrent() {
              assertCount += 1;
              if (assertCount >= 2) {
                await new Promise((r) => setTimeout(r, 60));
              }
            },
          },
        }),
      )
    ).wait();
    assert.equal(outPreempt.status, 'blocked');
    assert.equal(outPreempt.reason, 'busy');
    assert.equal(outPreempt.preStartBlocked, true);
    const recPreempt = JSON.parse(fs.readFileSync(preemptLog, 'utf8')) as { methods: string[] };
    assert.equal(recPreempt.methods.includes('turn/start'), false);

    // 4. 发前 CancelledBeforeSendAbort 结为 cancelled/cancelled_before_send；
    //    turn/start 确权后 onStarted 失败必须结为 unknown/start_record_failed（严禁放锁）
    const dCancel = createCodexGptDriver({ ...makeFakeCodexSpawnSpec({}, dir) });
    const outCancel = await (
      await dCancel.start(
        baseContext({
          cwd: dir,
          hooks: {
            onBeforeSend() {
              const err = new Error('stopped before send');
              err.name = 'CancelledBeforeSendAbort';
              throw err;
            },
          },
        }),
      )
    ).wait();
    assert.equal(outCancel.status, 'cancelled');
    assert.equal(outCancel.reason, 'cancelled_before_send');

    const dStartFail = createCodexGptDriver({ ...makeFakeCodexSpawnSpec({}, dir) });
    const outStartFail = await (
      await dStartFail.start(
        baseContext({
          cwd: dir,
          hooks: {
            onStarted() {
              throw new Error('store write failed');
            },
          },
        }),
      )
    ).wait();
    assert.equal(outStartFail.status, 'unknown');
    assert.equal(outStartFail.reason, 'start_record_failed');
    assert.equal(outStartFail.bindingPatch?.['turnId'], 'turn-codex-1');

    // 5. spawn 异步 ENOENT 错误被 child.on('error') 吸收，绝不击穿进程
    const dSpawnErr = createCodexGptDriver({
      buildSpawnSpec: ({ env }) => ({
        command: path.join(dir, 'nonexistent-codex-bin.exe'),
        args: [],
        env,
      }),
    });
    const outSpawnErr = await (await dSpawnErr.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outSpawnErr.status, 'failed');

    // 6. reconcileCodexRun 共享单一总预算（initialize 80ms + read 80ms 超过 120ms 预算 -> timeout）
    const recTimeout = await reconcileCodexRun(
      { runId: 'run-budget-1', cwd: dir, binding: { threadId: 'thr-b1', turnId: 'turn-b1' } },
      {
        budgetMs: 120,
        ...makeFakeCodexSpawnSpec({ delayInitMs: 80, delayReadMs: 80 }, dir),
      },
    );
    assert.equal(recTimeout.observedStatus, 'timeout');

    // 7. Rework-2：新建线程获 threadId 前忽略其他线程 turn/started；同步 spawn EPERM 不产生 unhandledRejection；
    //    静默探活受硬截止约束且探活期收到同轮增量不误报 turn_timeout；codex-gpt.probe() 握手验证拒非 Codex 程序
    const dOtherNotif = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({ emitOtherThreadTurnStartedOnInit: true }, dir),
    });
    const outOtherNotif = await (await dOtherNotif.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outOtherNotif.status, 'completed', '无关桌面线程通知绝不得误阻断新建空闲线程');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const recSyncErr = await reconcileCodexRun(
        { runId: 'run-sync-eperm', cwd: dir, binding: { threadId: 'thr-e1', turnId: 'turn-e1' } },
        {
          resolveExe: () => '/fake/codex',
          spawnFn: () => {
            throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
          },
        },
      );
      assert.equal(recSyncErr.observedStatus, 'unreachable');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, '同步 spawn 异常绝不得产生 unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    const dHardBound = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({ hangTurnAndDelayProbeReadMs: 300 }, dir),
      silenceWindowMs: 25,
      hardTimeoutMs: 75,
    });
    const outHardBound = await (await dHardBound.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outHardBound.status, 'unknown');
    assert.equal(outHardBound.reason, 'turn_timeout');

    const dDeltaAlive = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({ emitDeltaThenFailProbeRead: true }, dir),
      silenceWindowMs: 35,
      hardTimeoutMs: 1_500,
    });
    const outDeltaAlive = await (await dDeltaAlive.start(baseContext({ cwd: dir }))).wait();
    assert.equal(outDeltaAlive.status, 'completed');
    assert.equal(outDeltaAlive.reportText, '探活期有增量后正常完成');

    // codex-gpt.probe()：指向 node.exe 握手失败 -> available:false；指向可控 fake-codex-server 握手成功 -> available:true
    const dBadBin = createCodexGptDriver({
      resolveExe: () => process.execPath,
      probeTimeoutMs: 400,
    });
    const badProbe = await dBadBin.probe!();
    assert.equal(badProbe.available, false);
    assert.ok(badProbe.warnings?.includes('codex_probe_failed'));

    const dGoodBin = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec({}, dir),
      probeTimeoutMs: 2_000,
    });
    const goodProbe = await dGoodBin.probe!();
    assert.equal(goodProbe.available, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C7-1 集成回归：无 expectedLastTurnId 续聊 thread/resume 返回忙态（activeWriter / status.type）直接阻断且零 settings/update', async () => {
  const dir = withTempDir('ovsr-w4a-codex-resume-busy-');
  try {
    const busyObservedList: Array<Record<string, unknown>> = [
      { activeWriter: 'desktop-1', model: 'old-m', reasoningEffort: 'low' },
      { status: { type: 'active', activeFlags: [] }, model: 'old-m', reasoningEffort: 'low' },
    ];
    for (const [idx, resumeObserved] of busyObservedList.entries()) {
      const logPath = path.join(dir, `resume-busy-${idx}.json`);
      let boundCalled = false;
      const d = createCodexGptDriver({
        ...makeFakeCodexSpawnSpec({ logPath, resumeObserved }, dir),
      });
      const out = await (
        await d.start(
          baseContext({
            cwd: dir,
            threadId: `thr-busy-${idx}`,
            model: 'gpt-5-codex',
            thoughtLevel: 'high',
            hooks: { onBound: () => { boundCalled = true; } },
          }),
        )
      ).wait();
      assert.equal(out.status, 'blocked');
      assert.equal(out.reason, 'busy');
      assert.equal(out.preStartBlocked, true);
      assert.equal(boundCalled, false, 'thread/resume 返回忙态必须在 onBound 前阻断');
      const rec = JSON.parse(fs.readFileSync(logPath, 'utf8')) as { methods: string[] };
      assert.equal(rec.methods.includes('thread/settings/update'), false);
      assert.equal(rec.methods.includes('turn/start'), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K-02 集成回归：远端 unknown 禁滑入写盘；确认完成后本地写 report.md 失败且进程停稳落 failed/artifact_write_failed', async () => {
  const dir = withTempDir('ovsr-w4a-codex-k02-');
  const runsDir = path.join(dir, 'runs');
  try {
    // 1. 远端 turn/completed 返回 status='unknown'（即使流式已产生 final_answer）-> 保持 unknown 且不写盘
    const dUnknown = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          agentItems: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '绝不可写盘的正文' }],
          turnCompleteStatus: 'unknown',
        },
        dir,
      ),
    });
    const outUnknown = await (await dUnknown.start(baseContext({ runId: 'run-k02-unknown', cwd: dir, runsDir }))).wait();
    assert.equal(outUnknown.status, 'unknown');
    assert.equal(outUnknown.reason, 'turn_status_unknown');
    assert.equal(fs.existsSync(path.join(runsDir, 'run-k02-unknown', 'report.md')), false);

    // 2. 远端确认 completed + 本地写 report.md 失败（目标路径预占目录触发 EISDIR）+ 双进程停稳 -> failed/artifact_write_failed
    fs.mkdirSync(path.join(runsDir, 'run-k02-writefail', 'report.md'), { recursive: true });
    const dWriteFail = createCodexGptDriver({ ...makeFakeCodexSpawnSpec({}, dir) });
    const outWriteFail = await (
      await dWriteFail.start(baseContext({ runId: 'run-k02-writefail', cwd: dir, runsDir }))
    ).wait();
    assert.equal(outWriteFail.status, 'failed');
    assert.equal(outWriteFail.reason, 'artifact_write_failed');
    assert.equal(outWriteFail.result?.['originalStatus'], 'completed');
    assert.equal(outWriteFail.result?.['originalReason'], 'completed');
    assert.equal('artifactWriteFailed' in (outWriteFail.result ?? {}), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
