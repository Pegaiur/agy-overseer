// tests/integration/w2a-agy-acp.test.ts — 可控假 ACP 子进程集成测试（握手、环境清洗、图片、交付记账点、resume 禁降级与 8s 停稳）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DriverStartContextPort } from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  buildAgyAcpArgs,
  computePersistentGeminiDir,
  computePersistentSessionKey,
  computeTempGeminiDir,
  createAgyAcpDriver,
  createWorktreeManager,
  prepareCaseContext,
  wrapSourceContextSections,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';
import { createInProcessChild } from '../support/in-process-child.ts';
import { makeRealTempDir } from '../support/test-fs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP_WORKER = path.resolve(__dirname, '..', 'support', 'fake-acp-worker.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {
    // 忽略 Windows 强杀后短暂句柄占用，避免遮蔽断言结果
  }
}

function makeTempDir(prefix: string): string {
  return makeRealTempDir(prefix);
}

function makeFakeAgyDriver(
  baseTempDir: string,
  scenario: Record<string, unknown>,
  extraBaseEnv: Record<string, string> = {},
  stopBudgetMs = 2_000,
) {
  return createAgyAcpDriver({
    baseTempDir,
    stopBudgetMs,
    resolveExe: () => process.execPath,
    baseEnv: {
      ...process.env,
      ANTIGRAVITY_CSRF_TOKEN: 'secret-should-be-stripped',
      PLUGIN_DATA: 'C:/should-be-stripped',
      KEEP_ME: 'preserved-value',
      ...extraBaseEnv,
    },
    buildSpawnSpec: ({ defaultArgs, env }) => {
      // 断言默认构造参数严禁包含 --sandbox，且包含 --gemini-dir
      assert.equal(defaultArgs.includes('--sandbox'), false);
      assert.equal(defaultArgs.includes('--gemini-dir'), true);
      return {
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: {
          ...env,
          OVSR_FAKE_ACP_SCENARIO: JSON.stringify(scenario),
        },
      };
    },
  });
}

function baseContext(overrides: Partial<DriverStartContextPort>): DriverStartContextPort {
  return {
    runId: 'run-1',
    instanceId: 'sc-1',
    caseId: 'case-1',
    segment: 1,
    memberId: 'm1',
    role: 'author',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    brief: 'implement wave 2a',
    ephemeralTriState: 'unspecified',
    ...overrides,
  };
}

test('agy-acp 完整握手：环境清洗、entryPaths/imagePaths 透传、requested/observed、Wire usageSummary 与交付元数据延后记账', async () => {
  const dir = makeTempDir('ovsr-acp-ok-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  const logPath = path.join(dir, 'acp-log.json');
  fs.mkdirSync(workDir, { recursive: true });
  const imgPath = path.join(workDir, 'shot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  try {
    const driver = makeFakeAgyDriver(baseTemp, {
      logPath,
      failSetConfigIds: ['thought_level'],
      promptReplyText: 'hello from fake acp',
      emitUsageUpdates: [
        {
          sessionUpdate: 'usage_update',
          used: 3200,
          _meta: {
            antigravity: {
              turnUsage: { inputTokens: 400, cachedReadTokens: 600, outputTokens: 120 },
            },
          },
        },
      ],
      finalUsage: { inputTokens: 400, cachedReadTokens: 600, outputTokens: 120, totalTokens: 1120 },
    });

    const caseCtx = prepareCaseContext({
      caseRecord: {
        caseId: 'case-1',
        template: 'review_loop',
        segment: 1,
        brief: 'wave 2a brief',
        config: { entryPaths: ['AGENTS.md', 'docs/plan-rewrite.md'] },
      },
      scope: ['packages/drivers'],
      replies: [{ id: 12, fromMember: 'reviewer', text: 'looks good' }],
    });
    const rawPrompt = `${wrapSourceContextSections(caseCtx.sections, caseCtx.mode)}\n\n请完成任务`;

    const hookBindings: Array<{ stage: string; binding: Record<string, unknown> | undefined }> = [];
    const handle = await driver.start(
      baseContext({
        runId: 'run-ok-1',
        cwd: workDir,
        rawPrompt,
        caseContextEmbeddedInRawPrompt: true,
        imagePaths: ['shot.png'],
        model: 'gemini-pro',
        thoughtLevel: 'high',
        memberSlot: 2,
        keepSessionDir: true,
        pendingDeliveryMeta: {
          ...caseCtx.pendingDeliveryMeta,
          deliveredSourceRunId: 'run-prev-1',
          deliveredSourceMode: 'default',
        },
        hooks: {
          onBound: (b) => {
            hookBindings.push({ stage: 'bound', binding: { ...b } });
          },
          onBeforeSend: (p) => {
            hookBindings.push({ stage: 'beforeSend', binding: p?.binding ? { ...p.binding } : undefined });
          },
          onStarted: (p) => {
            hookBindings.push({ stage: 'started', binding: p?.binding ? { ...p.binding } : undefined });
          },
        },
      }),
    );

    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reportText, 'hello from fake acp');
    assert.equal(outcome.endTurnReceived, true);
    assert.equal(outcome.stopEvidence?.exitSeen, true);
    assert.equal(outcome.stopEvidence?.closeSeen, true);
    assert.equal(outcome.stopEvidence?.residualRisk, null);
    const okWarnings = (outcome.result?.['warnings'] as string[] | undefined) ?? [];
    assert.ok(
      okWarnings.some((w) => w.startsWith('config_set_failed:thought_level:')),
      `thought_level 降级告警必须透传至 result.warnings，实得：${JSON.stringify(okWarnings)}`,
    );

    // 交付元数据严禁出现在 bound / beforeSend，仅在 prompt 写确认后的 started 与结算补丁中写入
    const boundStage = hookBindings.find((h) => h.stage === 'bound')?.binding ?? {};
    const beforeSendStage = hookBindings.find((h) => h.stage === 'beforeSend')?.binding ?? {};
    const startedStage = hookBindings.find((h) => h.stage === 'started')?.binding ?? {};

    for (const key of ['deliveredReplyPostIds', 'deliveredSourceRunId', 'deliveredSourceMode', 'deliveredEntryPaths']) {
      assert.equal(key in boundStage, false, `bound 阶段严禁包含 ${key}`);
      assert.equal(key in beforeSendStage, false, `beforeSend 阶段严禁包含 ${key}`);
      assert.equal(key in startedStage, true, `started 阶段必须写入 ${key}`);
      assert.equal(key in (outcome.bindingPatch ?? {}), true, `结算补丁必须包含 ${key}`);
    }

    // 持久目录与 sessionKey 成对回显
    assert.equal(outcome.bindingPatch?.['sessionKey'], computePersistentSessionKey('case-1', 2));
    assert.equal(outcome.bindingPatch?.['acpSessionId'], 'acp-sess-1');
    assert.equal(outcome.bindingPatch?.['sessionId'], 'acp-sess-1');
    assert.equal(
      fs.existsSync(computePersistentGeminiDir(baseTemp, 'case-1', 2)),
      true,
      'keepSessionDir=true 时持久目录必须保留',
    );

    // Wire usageSummary 不伪造缺失 thoughtTokens/cachedWriteTokens
    assert.equal(outcome.usageSummary?.source, 'acp_wire');
    assert.equal(outcome.usageSummary?.inputTokens, 400);
    assert.equal(outcome.usageSummary?.cachedReadTokens, 600);
    assert.equal(outcome.usageSummary?.maxContextTokens, 3200);
    assert.equal('thoughtTokens' in (outcome.usageSummary ?? {}), false);

    // 核查子进程实际收到的环境、prompt 文本（含 [必读契约与入口]）与 raw base64 图片块
    const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as {
      envSample: Record<string, string | undefined>;
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    assert.equal(log.envSample['AGY_OVERSEER_WORKER_ROLE'], 'acp');
    assert.equal(log.envSample['ANTIGRAVITY_CSRF_TOKEN'], undefined);
    assert.equal(log.envSample['PLUGIN_DATA'], undefined);
    assert.equal(log.envSample['KEEP_ME'], 'preserved-value');

    const promptCall = log.paramsByMethod['session/prompt']?.[0] ?? {};
    const blocks = promptCall['prompt'] as Array<Record<string, unknown>>;
    assert.equal(blocks.length, 2);
    assert.ok(String(blocks[0]?.['text']).includes('[必读契约与入口]\nAGENTS.md\ndocs/plan-rewrite.md'));
    assert.equal(blocks[1]?.['type'], 'image');
    assert.equal(blocks[1]?.['mimeType'], 'image/png');
    assert.equal(blocks[1]?.['data'], VALID_PNG.toString('base64'));
    assert.equal(outcome.beforeImages?.length, 1);

    // 配置 requested/observed 分离（thought_level 失败时不伪造 observed=high）
    const cfg = outcome.bindingPatch?.['config'] as {
      requested: Record<string, unknown>;
      observed: Record<string, unknown>;
    };
    assert.equal(cfg.requested['model'], 'gemini-pro');
    assert.equal(cfg.observed['model'], 'gemini-pro');
    assert.equal(cfg.requested['thought_level'], 'high');
    assert.equal(cfg.observed['thought_level'], 'medium');
    assert.equal(cfg.requested['mode'], 'auto');
  } finally {
    cleanupDir(dir);
  }
});

test('agy-acp: session/resume 失败落 resume_failed + preStartBlocked=true 绝不退回 session/new，且回放不污染本轮正文', async () => {
  const dir = makeTempDir('ovsr-acp-resume-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 续聊持久目录缺失 -> 直接 resume_failed + preStartBlocked=true 且不重建空目录
    const missingDir = computePersistentGeminiDir(baseTemp, 'case-miss', 1);
    const driverMiss = makeFakeAgyDriver(baseTemp, {});
    const missHandle = await driverMiss.start(
      baseContext({
        runId: 'run-miss',
        caseId: 'case-miss',
        cwd: workDir,
        memberSlot: 1,
        keepSessionDir: true,
        resumeSessionId: 'old-sess-1',
      }),
    );
    const missOut = await missHandle.wait();
    assert.equal(missOut.status, 'blocked');
    assert.equal(missOut.reason, 'resume_failed');
    assert.equal(missOut.preStartBlocked, true);
    assert.equal(fs.existsSync(missingDir), false, '续聊缺失持久目录严禁重建空目录');

    // 2. session/resume RPC 错误 -> resume_failed + preStartBlocked=true，绝不调用 session/new，且不落交付元数据
    const logPath = path.join(dir, 'resume-err.json');
    const driverErr = makeFakeAgyDriver(baseTemp, { logPath, resumeMode: 'rpc_error' });
    const persistDir = computePersistentGeminiDir(baseTemp, 'case-err', 1);
    fs.mkdirSync(persistDir, { recursive: true });
    const errHandle = await driverErr.start(
      baseContext({
        runId: 'run-resume-err',
        caseId: 'case-err',
        cwd: workDir,
        memberSlot: 1,
        keepSessionDir: true,
        resumeSessionId: 'expired-sess',
        pendingDeliveryMeta: { deliveredReplyPostIds: [99] },
      }),
    );
    const errOut = await errHandle.wait();
    assert.equal(errOut.status, 'blocked');
    assert.equal(errOut.reason, 'resume_failed');
    assert.equal(errOut.preStartBlocked, true);
    assert.equal('deliveredReplyPostIds' in (errOut.bindingPatch ?? {}), false, '启前失败绝不得写入交付元数据');

    const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as { methods: string[] };
    assert.ok(log.methods.includes('session/resume'));
    assert.equal(log.methods.includes('session/new'), false, 'resume 失败绝不得退回 session/new');

    // 3. 正常 resume 回放文本绝不污染本轮正文，临时目录干净退出后自动清理
    const driverReplay = makeFakeAgyDriver(baseTemp, {
      resumeMode: 'omit_id',
      resumeReplayText: 'OLD_REPLAY_SHOULD_NOT_LEAK',
      promptReplyText: 'FRESH_TURN_TEXT',
    });
    const replayHandle = await driverReplay.start(
      baseContext({
        runId: 'run-replay-clean',
        cwd: workDir,
        resumeSessionId: 'valid-sess-42',
      }),
    );
    const replayOut = await replayHandle.wait();
    assert.equal(replayOut.status, 'completed');
    assert.equal(replayOut.reportText, 'FRESH_TURN_TEXT');
    assert.equal(replayOut.bindingPatch?.['acpSessionId'], 'valid-sess-42');
    assert.equal(replayOut.bindingPatch?.['sessionResumed'], true);
    assert.equal(
      fs.existsSync(computeTempGeminiDir(baseTemp, 'run-replay-clean')),
      false,
      '干净停稳后临时 gemini-<runId> 目录应自动清理',
    );
  } finally {
    cleanupDir(dir);
  }
});

test('agy-acp 权限窄放行/拒收、错误会话 -32602/未知 -32601、优雅取消、强杀保目录与 endTurnReceived 锁存', async () => {
  const dir = makeTempDir('ovsr-acp-stop-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 有效注入 ovsr-peer MCP 且严格匹配 ovsr-peer/ask_peer 参数 -> 窄放行 allow_once
    const peerLog = path.join(dir, 'peer-log.json');
    const peerDriver = makeFakeAgyDriver(baseTemp, { logPath: peerLog, promptMode: 'permission_peer' });
    const peerHandle = await peerDriver.start(
      baseContext({
        runId: 'run-peer-ok',
        cwd: workDir,
        mcpServers: [{ name: 'ovsr-peer', command: 'node', args: [] }],
        peerToolApproval: {
          serverName: 'ovsr-peer',
          toolName: 'ask_peer',
          expectedArgs: { target: 'reviewer', question: 'check?' },
        },
      }),
    );
    const peerOut = await peerHandle.wait();
    assert.equal(peerOut.status, 'completed');
    const peerData = JSON.parse(fs.readFileSync(peerLog, 'utf8')) as {
      serverRequestResponses: Array<{ result?: { outcome?: { outcome?: string; optionId?: string } } }>;
    };
    assert.equal(peerData.serverRequestResponses[0]?.result?.outcome?.outcome, 'selected');
    assert.equal(peerData.serverRequestResponses[0]?.result?.outcome?.optionId, 'opt-allow-1');

    // 2. 未授权权限请求 -> 答 cancelled 并触发 interaction_unavailable
    const unauthLog = path.join(dir, 'unauth-log.json');
    const unauthDriver = makeFakeAgyDriver(baseTemp, { logPath: unauthLog, promptMode: 'permission_unauth' });
    const unauthHandle = await unauthDriver.start(baseContext({ runId: 'run-unauth', cwd: workDir }));
    const unauthOut = await unauthHandle.wait();
    assert.equal(unauthOut.status, 'blocked');
    assert.equal(unauthOut.reason, 'interaction_unavailable');
    const unauthData = JSON.parse(fs.readFileSync(unauthLog, 'utf8')) as {
      serverRequestResponses: Array<{ result?: { outcome?: { outcome?: string } } }>;
    };
    assert.equal(unauthData.serverRequestResponses[0]?.result?.outcome?.outcome, 'cancelled');

    // 3. 错会话 -32602 与未知请求 -32601
    const edgeLog = path.join(dir, 'edge-log.json');
    const edgeDriver = makeFakeAgyDriver(baseTemp, { logPath: edgeLog, promptMode: 'server_edge_requests' });
    const edgeHandle = await edgeDriver.start(baseContext({ runId: 'run-edge-req', cwd: workDir }));
    assert.equal((await edgeHandle.wait()).status, 'completed');
    const edgeData = JSON.parse(fs.readFileSync(edgeLog, 'utf8')) as {
      serverRequestResponses: Array<{ error?: { code?: number } }>;
    };
    assert.equal(edgeData.serverRequestResponses[0]?.error?.code, -32602);
    assert.equal(edgeData.serverRequestResponses[1]?.error?.code, -32601);

    // 4. 优雅取消：发 session/cancel -> 收 stopReason: 'cancelled' -> 干净 6 键 stopEvidence
    let cancelStarted!: () => void;
    const cancelReady = new Promise<void>((r) => {
      cancelStarted = r;
    });
    const cancelDriver = makeFakeAgyDriver(baseTemp, { promptMode: 'hang_cancel_ok' });
    const cancelHandle = await cancelDriver.start(
      baseContext({
        runId: 'run-cancel-ok',
        cwd: workDir,
        hooks: { onStarted: () => cancelStarted() },
      }),
    );
    await cancelReady;
    const cancelEv = await cancelHandle.stop('cancelled');
    const cancelOut = await cancelHandle.wait();
    assert.equal(cancelOut.status, 'cancelled');
    assert.equal(cancelOut.reason, 'cancelled');
    assert.equal(cancelEv?.protocolStop, true);
    assert.equal(cancelEv?.forced, false);
    assert.equal(cancelEv?.residualRisk, null);

    // 5. 顽固进程拒退 -> 强杀落 unknown 且保留并披露临时 gemini-<runId> 目录
    let stubbornStarted!: () => void;
    const stubbornReady = new Promise<void>((r) => {
      stubbornStarted = r;
    });
    const stubbornDriver = makeFakeAgyDriver(baseTemp, { promptMode: 'hang_stubborn' }, {}, 3_200);
    const stubbornHandle = await stubbornDriver.start(
      baseContext({
        runId: 'run-stubborn-kill',
        cwd: workDir,
        hooks: { onStarted: () => stubbornStarted() },
      }),
    );
    await stubbornReady;
    const stubbornEv = await stubbornHandle.stop('cancelled');
    const stubbornOut = await stubbornHandle.wait();
    assert.equal(stubbornOut.status, 'unknown');
    assert.equal(stubbornEv?.forced, true);
    assert.ok(
      stubbornEv?.residualRisk === 'descendants_unverified' ||
        stubbornEv?.residualRisk === 'kill_timeout',
      `强杀必须记录明确残留风险，实际为 ${String(stubbornEv?.residualRisk)}`,
    );
    assert.equal(stubbornOut.result?.['tempSessionDirPreserved'], true);
    assert.equal(
      fs.existsSync(computeTempGeminiDir(baseTemp, 'run-stubborn-kill')),
      true,
      '停稳证据不足时必须保留临时目录并披露',
    );

    // 6. endTurnReceived 锁存保护：完成后晚到 stop 绝不发 session/cancel 且保持 completed
    const lateStopLog = path.join(dir, 'late-stop-log.json');
    const lateDriver = makeFakeAgyDriver(baseTemp, {
      logPath: lateStopLog,
      promptReplyText: 'completed before late stop',
    });
    const lateHandle = await lateDriver.start(
      baseContext({ runId: 'run-late-stop', cwd: workDir }),
    );
    const lateOut = await lateHandle.wait();
    assert.equal(lateHandle.endTurnReceived, true);
    await lateHandle.stop('cancelled');
    assert.equal(lateOut.status, 'completed');
    assert.equal(lateOut.reportText, 'completed before late stop');
    const lateData = JSON.parse(fs.readFileSync(lateStopLog, 'utf8')) as { methods: string[] };
    assert.equal(lateData.methods.includes('session/cancel'), false, '锁存 endTurnReceived 后严禁发 session/cancel');

    // 7. 校验 buildAgyAcpArgs 参数契约
    const args = buildAgyAcpArgs('/tmp/gemini-dir');
    assert.deepEqual(args, [
      'acp',
      '--process-per-session',
      '--include-default-customizations=false',
      '--disable-telemetry',
      '--gemini-dir',
      '/tmp/gemini-dir',
    ]);
  } finally {
    cleanupDir(dir);
  }
});

test('agy-acp session/new 缺失 model 选项时启前 Fail-Closed 阻断（blocked/model_unavailable + preStartBlocked，零 prompt 发送与临时目录清理）', async () => {
  const dir = makeTempDir('ovsr-acp-nomodel-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    for (const [idx, reqModel] of (['claude-opus-5-5', undefined] as const).entries()) {
      const runId = `run-no-model-${idx}`;
      const logPath = path.join(dir, `log-${idx}.json`);
      let beforeSendCalled = false;
      let startedCalled = false;
      const driver = makeFakeAgyDriver(baseTemp, {
        logPath,
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] }],
        promptReplyText: '⚠ failed to construct executor: plan model not specified; you must specify a valid model',
      });
      const handle = await driver.start(
        baseContext({
          runId,
          cwd: workDir,
          ...(reqModel ? { model: reqModel } : {}),
          pendingDeliveryMeta: { deliveredEntryPaths: ['AGENTS.md'] },
          hooks: {
            onBeforeSend: () => {
              beforeSendCalled = true;
            },
            onStarted: () => {
              startedCalled = true;
            },
          },
        }),
      );
      const out = await handle.wait();
      assert.equal(out.status, 'blocked');
      assert.equal(out.reason, 'model_unavailable');
      assert.equal(out.preStartBlocked, true);
      assert.equal(beforeSendCalled, false, 'model_unavailable 必须在 onBeforeSend 前阻断');
      assert.equal(startedCalled, false, 'model_unavailable 严禁触发 onStarted');
      assert.equal('deliveredEntryPaths' in (out.bindingPatch ?? {}), false, '阻断运行严禁携带 delivered*');
      const warnings = (out.result?.['warnings'] as string[] | undefined) ?? [];
      assert.ok(warnings.includes('config_option_missing:model'));
      const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as { methods: string[] };
      assert.equal(log.methods.includes('session/prompt'), false, '缺失 model 时严禁发送 session/prompt');
      assert.equal(fs.existsSync(computeTempGeminiDir(baseTemp, runId)), false, '干净停稳后临时目录必须清理');
    }
  } finally {
    cleanupDir(dir);
  }
});

test('C8-4 回归：agy-acp 缺 exe 直接 preStartBlocked 不建目录且零 spawn；onBound 拿到 acpSessionId 前不含 sessionKey', async () => {
  const dir = makeTempDir('ovsr-acp-c84-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 未传 buildSpawnSpec 且 resolveExe 返回 null -> 直接 blocked/executable_not_found + preStartBlocked，不建目录不 spawn
    let spawnCalled = false;
    const missingDriver = createAgyAcpDriver({
      baseTempDir: baseTemp,
      resolveExe: () => null,
      spawnFn: (() => {
        spawnCalled = true;
        throw new Error('should not spawn when executable missing');
      }) as never,
    });
    const missingHandle = await missingDriver.start(
      baseContext({
        runId: 'run-missing-exe-1',
        caseId: 'case-missing-exe',
        cwd: workDir,
        memberSlot: 1,
        keepSessionDir: true,
      }),
    );
    const missingOut = await missingHandle.wait();
    assert.equal(spawnCalled, false);
    assert.equal(missingOut.status, 'blocked');
    assert.equal(missingOut.reason, 'executable_not_found');
    assert.equal(missingOut.preStartBlocked, true);
    assert.deepEqual(missingOut.result?.['warnings'], ['agy_not_installed']);
    assert.equal(
      fs.existsSync(computePersistentGeminiDir(baseTemp, 'case-missing-exe', 1)),
      false,
      '缺 exe 阻断时严禁提前创建持久目录',
    );
    assert.equal(
      fs.existsSync(computeTempGeminiDir(baseTemp, 'run-missing-exe-1')),
      false,
      '缺 exe 阻断时严禁提前创建临时目录',
    );

    // 2. 正常启动时 onBound 在拿到 acpSessionId 前严禁含 sessionKey；拿到 acpSessionId 后于 beforeSend/started/结算补丁成对写入
    const stages: Array<{ stage: string; binding: Record<string, unknown> }> = [];
    const okDriver = makeFakeAgyDriver(baseTemp, { promptReplyText: 'c84 ok' });
    const expectedKey = computePersistentSessionKey('case-c84-bind', 3);
    const okHandle = await okDriver.start(
      baseContext({
        runId: 'run-c84-bind',
        caseId: 'case-c84-bind',
        cwd: workDir,
        memberSlot: 3,
        sessionKey: expectedKey,
        keepSessionDir: true,
        hooks: {
          onBound: (b) => { stages.push({ stage: 'bound', binding: { ...b } }); },
          onBeforeSend: (p) => { stages.push({ stage: 'beforeSend', binding: { ...(p?.binding ?? {}) } }); },
          onStarted: (p) => { stages.push({ stage: 'started', binding: { ...(p?.binding ?? {}) } }); },
        },
      }),
    );
    const okOut = await okHandle.wait();
    assert.equal(okOut.status, 'completed');

    const bound = stages.find((s) => s.stage === 'bound')?.binding ?? {};
    const beforeSend = stages.find((s) => s.stage === 'beforeSend')?.binding ?? {};
    const started = stages.find((s) => s.stage === 'started')?.binding ?? {};

    assert.equal('acpSessionId' in bound, false);
    assert.equal('sessionKey' in bound, false, 'onBound 拿到 acpSessionId 前严禁提前写入 sessionKey');
    assert.equal(beforeSend['acpSessionId'], 'acp-sess-1');
    assert.equal(beforeSend['sessionKey'], expectedKey);
    assert.equal(started['acpSessionId'], 'acp-sess-1');
    assert.equal(started['sessionKey'], expectedKey);
    assert.equal(okOut.bindingPatch?.['acpSessionId'], 'acp-sess-1');
    assert.equal(okOut.bindingPatch?.['sessionKey'], expectedKey);
  } finally {
    cleanupDir(dir);
  }
});

async function waitUntil(pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil timed out');
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# wave3 test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
}

test('Wave 3 #755 阻塞 3：agy-acp 协商期短暂观测 plan（随后 model 回包全量配置切回 default，无独立通知）保留 write_host_mode_plan；全程 default 不告警', async () => {
  const dir = makeTempDir('ovsr-acp-w3-transient-plan-');
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  const makeTransientChild = (initialMode: string, afterModelMode: string, setModeCalls: string[]) =>
    createInProcessChild((msg, ch) => {
      const method = String(msg['method'] ?? '');
      const id = msg['id'] as number | undefined;
      if (method === 'initialize') {
        ch.send({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } });
      } else if (method === 'session/new') {
        ch.send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: `sess-${initialMode}`,
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'old-model', options: [{ value: 'old-model' }, { value: 'gemini-helium' }] },
              { id: 'mode', category: 'mode', currentValue: initialMode, options: [{ value: 'default' }, { value: 'plan' }] },
            ],
          },
        });
      } else if (method === 'session/set_config_option') {
        const p = msg['params'] as Record<string, unknown>;
        if (p['configId'] === 'mode') {
          setModeCalls.push(String(p['value']));
        }
        // 仅通过 model 回包的完整 configOptions 把 mode 切至 afterModelMode，期间无独立 session/update
        ch.send({
          jsonrpc: '2.0',
          id,
          result: {
            configOptions: [
              { id: 'model', category: 'model', currentValue: String(p['value']), options: [{ value: 'old-model' }, { value: 'gemini-helium' }] },
              { id: 'mode', category: 'mode', currentValue: afterModelMode, options: [{ value: 'default' }, { value: 'plan' }] },
            ],
          },
        });
      } else if (method === 'session/prompt') {
        ch.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: `sess-${initialMode}`,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'transient ok' } },
          },
        });
        ch.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      } else if (method === 'session/close') {
        ch.send({ jsonrpc: '2.0', id, result: {} });
        ch.exitClean(0);
      }
    }).proc;

  try {
    const setModeCallsA: string[] = [];
    const driverA = createAgyAcpDriver({
      baseTempDir: baseTemp,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => makeTransientChild('plan', 'default', setModeCallsA),
    });
    const outA = await (
      await driverA.start(
        baseContext({
          runId: 'run-w3-transient-plan',
          cwd: workDir,
          access: 'write',
          purpose: 'implement',
          model: 'gemini-helium',
          mode: null,
        }),
      )
    ).wait();
    assert.equal(outA.status, 'completed');
    const warnsA = (outA.result?.['warnings'] as string[]) ?? [];
    assert.equal(warnsA.filter((w) => w === 'write_host_mode_plan').length, 1);
    const diagA = (outA.bindingPatch?.['configDiagnostics'] as Record<string, Record<string, unknown>>)?.['mode'];
    assert.deepEqual(
      {
        requested: diagA?.['requested'],
        observed: diagA?.['observed'],
        decision: diagA?.['decision'],
        runtimeDrifted: diagA?.['runtimeDrifted'],
      },
      { requested: null, observed: 'default', decision: 'host_default_preserved', runtimeDrifted: false },
    );
    assert.deepEqual(setModeCallsA, []);

    const setModeCallsB: string[] = [];
    const driverB = createAgyAcpDriver({
      baseTempDir: baseTemp,
      buildSpawnSpec: ({ env }) => ({ command: 'fake', args: [], env }),
      spawnFn: () => makeTransientChild('default', 'default', setModeCallsB),
    });
    const outB = await (
      await driverB.start(
        baseContext({
          runId: 'run-w3-always-default',
          cwd: workDir,
          access: 'write',
          purpose: 'implement',
          model: 'gemini-helium',
          mode: null,
        }),
      )
    ).wait();
    assert.equal(outB.status, 'completed');
    const warnsB = (outB.result?.['warnings'] as string[]) ?? [];
    assert.equal(warnsB.includes('write_host_mode_plan'), false);
    const diagB = (outB.bindingPatch?.['configDiagnostics'] as Record<string, Record<string, unknown>>)?.['mode'];
    assert.equal(diagB?.['observed'], 'default');
    assert.equal(diagB?.['decision'], 'host_default_preserved');
    assert.deepEqual(setModeCallsB, []);
  } finally {
    cleanupDir(dir);
  }
});

test('Wave 3 端到端：写任务 mode:null 观测宿主 PLAN 经真实 Sidecar+WorktreeManager 冻结结算，验证 worktree 零变更落 write_delivery_unverified 与 direct 零编辑正常闭案并保留告警', async () => {
  const dir = makeTempDir('ovsr-acp-w3-plan-e2e-');
  const repoDir = path.join(dir, 'repo');
  const wtBase = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  const sigDir = path.join(dir, 'signals');
  const dbPath = path.join(dir, 'state.sqlite');
  const workersPath = path.join(dir, 'workers.json');
  const logPath = path.join(dir, 'plan-log.json');
  initGitRepo(repoDir);
  fs.mkdirSync(wtBase, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      slots: {
        worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: 'auto' },
      },
    }),
    'utf8',
  );

  const driver = makeFakeAgyDriver(wtBase, {
    logPath,
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
      { id: 'mode', category: 'mode', currentValue: 'PLAN', options: [{ value: 'auto' }, { value: 'plan' }] },
    ],
    promptReplyText: '仅返回计划正文，未编辑文件',
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(driver);
  const worktreeManager = createWorktreeManager({ baseTempDir: wtBase, runsDir });
  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const engine = new CaseEngine({
    instanceId: 'inst-w3-plan-e2e',
    store,
    drivers,
    signals,
    runsDir,
    worktreesDir: wtBase,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    workersLoader: new WorkersConfigLoader(workersPath),
    worktreeManager,
    runsDir,
  });

  try {
    // 1. 隔离 worktree 写任务（显式 mode:null，零文件改动）-> 冻结 hasChanges:false -> write_delivery_unverified 且告警落库
    const wtStart = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-e2e-wt',
        projectPath: repoDir,
        adapter: 'agy-acp',
        model: 'gemini-helium',
        purpose: 'implement',
        mode: null,
        workspace: { mode: 'worktree' },
        brief: '隔离写任务观测 PLAN',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(wtStart.caseId)?.state === 'waiting');

    const wtRun = store.queryRunDetail(wtStart.runId, 'internal_gather')!;
    const wtCase = store.queryCaseDetail(wtStart.caseId)!;
    const wtStatus = store.queryCaseStatus(wtStart.caseId)!;
    const wtWarnings = (wtRun.result?.['warnings'] as string[]) ?? [];
    assert.equal(wtWarnings.filter((w) => w === 'write_host_mode_plan').length, 1);
    const wtDiag = (wtRun.binding['configDiagnostics'] as Record<string, Record<string, unknown>>)?.['mode'];
    assert.deepEqual(
      {
        requested: wtDiag?.['requested'],
        observed: wtDiag?.['observed'],
        decision: wtDiag?.['decision'],
        runtimeDrifted: wtDiag?.['runtimeDrifted'],
      },
      { requested: null, observed: 'PLAN', decision: 'host_default_preserved', runtimeDrifted: false },
    );
    assert.strictEqual(wtRun.execution['mode'], null);
    assert.strictEqual(wtRun.input['mode'], null);
    assert.strictEqual(wtCase.members[0]?.['mode'], null);
    const wtBasis = wtRun.result?.['reviewBasis'] as Record<string, unknown>;
    assert.equal(wtBasis?.['kind'], 'frozen');
    assert.equal(wtBasis?.['hasChanges'], false);
    const wtAssess = wtRun.result?.['deliveryAssessment'] as Record<string, unknown>;
    assert.equal(wtAssess?.['effective'], false);
    assert.equal(wtAssess?.['reason'], 'write_delivery_unverified');
    assert.equal(wtStatus.state, 'waiting');
    assert.equal(wtStatus.reason, 'write_delivery_unverified');
    assert.equal(wtStatus.exit?.class, 'needs_ruling');

    const log = JSON.parse(fs.readFileSync(logPath, 'utf8')) as {
      paramsByMethod?: Record<string, Array<{ configId?: string; value?: string }>>;
    };
    const setModeCalls = (log.paramsByMethod?.['session/set_config_option'] ?? []).filter((p) => p.configId === 'mode');
    assert.deepEqual(setModeCalls, [], '显式 mode:null 严禁向宿主主动下发 set_config_option(mode)');

    // 2. 原地 direct 写任务（显式 mode:null，零编辑且 writeDenied===0）-> 正常闭案且告警落库
    const directStart = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-e2e-direct',
        projectPath: repoDir,
        adapter: 'agy-acp',
        model: 'gemini-helium',
        purpose: 'implement',
        mode: null,
        workspace: { mode: 'direct' },
        brief: '原地写任务观测 PLAN',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(directStart.caseId)?.state === 'closed');

    const directRun = store.queryRunDetail(directStart.runId, 'internal_gather')!;
    const directCase = store.queryCaseDetail(directStart.caseId)!;
    const directStatus = store.queryCaseStatus(directStart.caseId)!;
    const directWarnings = (directRun.result?.['warnings'] as string[]) ?? [];
    assert.equal(directWarnings.filter((w) => w === 'write_host_mode_plan').length, 1);
    const directDiag = (directRun.binding['configDiagnostics'] as Record<string, Record<string, unknown>>)?.['mode'];
    assert.deepEqual(
      {
        requested: directDiag?.['requested'],
        observed: directDiag?.['observed'],
        decision: directDiag?.['decision'],
        runtimeDrifted: directDiag?.['runtimeDrifted'],
      },
      { requested: null, observed: 'PLAN', decision: 'host_default_preserved', runtimeDrifted: false },
    );
    assert.strictEqual(directRun.execution['mode'], null);
    assert.strictEqual(directRun.input['mode'], null);
    assert.strictEqual(directCase.members[0]?.['mode'], null);
    const directBasis = directRun.result?.['reviewBasis'] as Record<string, unknown>;
    assert.equal(directBasis?.['kind'], 'live');
    const directAssess = directRun.result?.['deliveryAssessment'] as Record<string, unknown>;
    assert.equal(directAssess?.['effective'], true);
    assert.equal(directStatus.state, 'closed');
    assert.equal(directStatus.reason, 'single_completed');
    assert.equal(directStatus.exit?.class, 'converged');
  } finally {
    await engine.disposeAll();
    store.close();
    cleanupDir(dir);
  }
});
