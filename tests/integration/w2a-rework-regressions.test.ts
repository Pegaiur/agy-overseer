// tests/integration/w2a-rework-regressions.test.ts — Wave 2A 评审缺陷全量回归测试（零孤儿竞态、延迟取消、终态仲裁、Windows .cmd 与归属守卫）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DriverStartContextPort } from '@ovsr/protocol';
import { probeWorkspace } from '@ovsr/platform';
import {
  computePersistentGeminiDir,
  createAgyAcpDriver,
  createHermesAcpDriver,
  createWorktreeManager,
} from '@ovsr/drivers';
import { resolveOutcomeSettlement } from '@ovsr/sidecar';
import {
  formatWinNodeScriptCmd,
  getEnvCaseInsensitive,
  setEnvCaseInsensitive,
} from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP_WORKER = path.resolve(__dirname, '..', 'support', 'fake-acp-worker.ts');

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {
    // 忽略 Windows 强杀后短暂句柄占用
  }
}

function makeFakeDriver(
  baseTempDir: string,
  scenario: Record<string, unknown>,
  onSpawn?: () => void,
) {
  return createAgyAcpDriver({
    baseTempDir,
    stopBudgetMs: 2_500,
    buildSpawnSpec: ({ defaultArgs, env }) => {
      onSpawn?.();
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

function ctx(overrides: Partial<DriverStartContextPort>): DriverStartContextPort {
  return {
    runId: 'run-reg-1',
    instanceId: 'sc-1',
    caseId: 'case-reg-1',
    segment: 1,
    memberId: 'm1',
    role: 'author',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    brief: 'regression',
    ephemeralTriState: 'unspecified',
    ...overrides,
  };
}

test('回归 P0#1：onBound 异步窗口并发 stop 绝不拉起子进程、零孤儿且干净返回 cancelled_before_send', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-reg-race-'));
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    let spawnCount = 0;
    let releaseBound!: () => void;
    let enteredBound!: () => void;
    const boundEntered = new Promise<void>((r) => {
      enteredBound = r;
    });
    const boundGate = new Promise<void>((r) => {
      releaseBound = r;
    });

    const driver = makeFakeDriver(baseTemp, {}, () => {
      spawnCount += 1;
    });

    const handle = await driver.start(
      ctx({
        runId: 'run-race-1',
        cwd: workDir,
        hooks: {
          onBound: async () => {
            enteredBound();
            await boundGate;
          },
        },
      }),
    );

    await boundEntered;
    const stopPromise = handle.stop('cancelled');
    releaseBound();
    const ev = await stopPromise;
    const out = await handle.wait();

    assert.equal(spawnCount, 0, 'onBound 期间收到 stop() 绝不可再拉起子进程');
    assert.equal(out.status, 'cancelled');
    assert.equal(out.reason, 'cancelled_before_send');
    assert.equal(ev?.exitSeen, null);
    assert.equal(ev?.closeSeen, null);
    assert.equal(ev?.residualRisk, null);
  } finally {
    cleanupDir(dir);
  }
});

test('回归 P0#2：延迟 session/cancel 等待取消终帧、onStarted/权限拒收不被 end_turn 覆写、session_new_failed 落 failed 与空终帧不伪造完成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-reg-proto-'));
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 异步延迟 120ms 返回 cancel 终帧 -> 正常等待并落 cancelled/cancelled
    let cancelReady!: () => void;
    const cancelGate = new Promise<void>((r) => {
      cancelReady = r;
    });
    const delayCancelDriver = makeFakeDriver(baseTemp, {
      promptMode: 'hang_cancel_delayed',
      cancelDelayMs: 120,
    });
    const hDelay = await delayCancelDriver.start(
      ctx({
        runId: 'run-delay-cancel',
        cwd: workDir,
        hooks: { onStarted: () => cancelReady() },
      }),
    );
    await cancelGate;
    const delayEv = await hDelay.stop('cancelled');
    const delayOut = await hDelay.wait();
    assert.equal(delayOut.status, 'cancelled');
    assert.equal(delayOut.reason, 'cancelled');
    assert.equal(delayEv?.protocolStop, true);
    assert.equal(delayEv?.residualRisk, null);

    // 2. onStarted 抛错同时 Agent 返回 end_turn -> 必须保留 blocked/start_record_failed 且 preStartBlocked 不为 true
    const startErrDriver = makeFakeDriver(baseTemp, {
      promptReplyText: 'completed despite onStarted error',
    });
    const hStartErr = await startErrDriver.start(
      ctx({
        runId: 'run-start-rec-fail',
        cwd: workDir,
        hooks: {
          onStarted: async () => {
            await new Promise((r) => setTimeout(r, 30));
            throw new Error('store markStarted failed');
          },
        },
      }),
    );
    const startErrOut = await hStartErr.wait();
    assert.equal(startErrOut.status, 'blocked');
    assert.equal(startErrOut.reason, 'start_record_failed');
    assert.equal(startErrOut.preStartBlocked, undefined);

    // 3. 未授权权限被拒后 Agent 仍返回 end_turn -> 必须保持 blocked/interaction_unavailable
    const permEndDriver = makeFakeDriver(baseTemp, {
      promptMode: 'permission_unauth_then_end_turn',
      promptReplyText: 'ignoring refusal',
    });
    const hPermEnd = await permEndDriver.start(ctx({ runId: 'run-perm-end', cwd: workDir }));
    const permEndOut = await hPermEnd.wait();
    assert.equal(permEndOut.status, 'blocked');
    assert.equal(permEndOut.reason, 'interaction_unavailable');

    // 4. session/new 返回空 ID -> 落 failed/session_new_failed（绝不误归 blocked）
    const emptySessDriver = makeFakeDriver(baseTemp, { sessionNewId: '' });
    const emptySessOut = await (await emptySessDriver.start(ctx({ runId: 'run-new-empty', cwd: workDir }))).wait();
    assert.equal(emptySessOut.status, 'failed');
    assert.equal(emptySessOut.reason, 'session_new_failed');
    assert.equal(emptySessOut.preStartBlocked, undefined);

    // 5. session/prompt 返回空对象 {} -> 落 failed/missing_stop_reason（绝不伪造 completed/end_turn）
    const emptyResDriver = makeFakeDriver(baseTemp, { promptMode: 'empty_result' });
    const emptyResOut = await (await emptyResDriver.start(ctx({ runId: 'run-empty-res', cwd: workDir }))).wait();
    assert.equal(emptyResOut.status, 'failed');
    assert.equal(emptyResOut.reason, 'missing_stop_reason');

    // 6. 未请求停止收到 stopReason: 'cancelled' -> 落 failed/unexpected_cancelled
    const unreqCancelDriver = makeFakeDriver(baseTemp, { promptMode: 'unexpected_cancelled' });
    const unreqOut = await (await unreqCancelDriver.start(ctx({ runId: 'run-unreq-cancel', cwd: workDir }))).wait();
    assert.equal(unreqOut.status, 'failed');
    assert.equal(unreqOut.reason, 'unexpected_cancelled');
  } finally {
    cleanupDir(dir);
  }
});

test('回归 P0#3 & P1#4：Windows .cmd 真实启动、持久目录归属错配、sourceRunId Fail-Closed 与隔离 worktree 缺基线仲裁', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-reg-agy-'));
  const workDir = path.join(dir, 'work');
  const baseTemp = path.join(dir, 'wt-base');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 持久目录与 memberSlot 归属错配 -> resume_failed + preStartBlocked: true
    const m2Dir = computePersistentGeminiDir(baseTemp, 'case-own', 2);
    fs.mkdirSync(m2Dir, { recursive: true });
    const ownDriver = makeFakeDriver(baseTemp, {});
    const ownOut = await (
      await ownDriver.start(
        ctx({
          runId: 'run-own-mismatch',
          caseId: 'case-own',
          cwd: workDir,
          memberSlot: 1,
          sessionDir: m2Dir,
          keepSessionDir: true,
          resumeSessionId: 'sess-old',
        }),
      )
    ).wait();
    assert.equal(ownOut.status, 'blocked');
    assert.equal(ownOut.reason, 'resume_failed');
    assert.equal(ownOut.preStartBlocked, true);

    // 2. 指定 sourceRunId 但未注入 resolveSourceRun -> Fail-Closed blocked + preStartBlocked: true
    const noResOut = await (
      await ownDriver.start(
        ctx({
          runId: 'run-no-src-res',
          cwd: workDir,
          sourceRunId: 'run-upstream-1',
          sourceMode: 'changes',
        }),
      )
    ).wait();
    assert.equal(noResOut.status, 'blocked');
    assert.equal(noResOut.reason, 'source_resolver_unavailable');
    assert.equal(noResOut.preStartBlocked, true);

    // 3. 隔离 attached worktree 缺少 baseline.commitRef -> 完成后仲裁为 unknown/missing_baseline_commit（含空正文优先保护）
    const missingBaseDriver = makeFakeDriver(baseTemp, { promptReplyText: 'done without baseline' });
    const missingBaseWorktree = {
      attached: true as const,
      kind: 'worktree' as const,
      worktreePath: workDir,
      worktreeCwd: workDir,
      cwdRel: '.',
      checkoutRoot: workDir,
      checkoutKey: 'git:test',
      repoKey: 'git:repo',
      scope: [],
      dirtyScopedFiles: [],
      baseline: { commitRef: null },
    };
    const missingBaseOut = await (
      await missingBaseDriver.start(
        ctx({
          runId: 'run-no-baseline',
          cwd: workDir,
          worktree: missingBaseWorktree,
        }),
      )
    ).wait();
    assert.equal(missingBaseOut.status, 'unknown');
    assert.equal(missingBaseOut.reason, 'missing_baseline_commit');

    const missingBaseEmptyDriver = makeFakeDriver(baseTemp, { promptReplyText: '   \n\t  ' });
    const missingBaseEmptyOut = await (
      await missingBaseEmptyDriver.start(
        ctx({
          runId: 'run-no-baseline-empty',
          cwd: workDir,
          access: 'write',
          worktree: missingBaseWorktree,
        }),
      )
    ).wait();
    assert.equal(missingBaseEmptyOut.status, 'unknown', '隔离 worktree 缺基线遇空正文严禁被 empty_output 绕过留锁');
    assert.equal(missingBaseEmptyOut.reason, 'missing_baseline_commit');
    assert.equal(missingBaseEmptyOut.result?.['originalStatus'], 'completed');
    assert.equal(missingBaseEmptyOut.result?.['originalReason'], 'end_turn');

    // 只读复挂缺基线 + 空正文 -> 按契约 A 读轮空回落 failed/empty_output（绝不被缺基线分支截走）；非空正文保持 unknown/missing_baseline_commit
    const missingBaseReadEmptyOut = await (
      await makeFakeDriver(baseTemp, { promptReplyText: '   ' }).start(
        ctx({
          runId: 'run-no-baseline-read-empty',
          cwd: workDir,
          access: 'read',
          purpose: 'review',
          worktree: missingBaseWorktree,
        }),
      )
    ).wait();
    assert.equal(missingBaseReadEmptyOut.status, 'failed');
    assert.equal(missingBaseReadEmptyOut.reason, 'empty_output');

    const missingBaseReadNonEmptyOut = await (
      await makeFakeDriver(baseTemp, { promptReplyText: 'read review done' }).start(
        ctx({
          runId: 'run-no-baseline-read-ok',
          cwd: workDir,
          access: 'read',
          purpose: 'review',
          worktree: missingBaseWorktree,
        }),
      )
    ).wait();
    assert.equal(missingBaseReadNonEmptyOut.status, 'unknown');
    assert.equal(missingBaseReadNonEmptyOut.reason, 'missing_baseline_commit');

    // Hermes 隔离写轮缺基线同样归口 unknown/missing_baseline_commit（P1-1）
    const hermesMissingBase = createHermesAcpDriver({
      stopBudgetMs: 2_500,
      resolveExe: () => process.execPath,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: '' }) },
      }),
    });
    const hermesMissingOut = await (
      await hermesMissingBase.start(
        ctx({
          runId: 'run-hermes-no-baseline-empty',
          cwd: workDir,
          access: 'write',
          purpose: 'rework',
          worktree: missingBaseWorktree,
        }),
      )
    ).wait();
    assert.equal(hermesMissingOut.status, 'unknown');
    assert.equal(hermesMissingOut.reason, 'missing_baseline_commit');

    // 4. Windows 真实 .cmd shim（同目录含无扩展名 POSIX shim）端到端 probe 与拉起
    if (process.platform === 'win32') {
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\nexit 1\n', 'utf8');
      fs.writeFileSync(
        path.join(binDir, 'agy.cmd'),
        formatWinNodeScriptCmd(FAKE_ACP_WORKER),
        'utf8',
      );
      const currentPath = getEnvCaseInsensitive(process.env, 'PATH') ?? '';
      const cmdEnv: Record<string, string | undefined> = { ...process.env };
      setEnvCaseInsensitive(
        cmdEnv,
        'PATH',
        currentPath.length > 0 ? `${binDir};${currentPath}` : binDir,
      );
      setEnvCaseInsensitive(
        cmdEnv,
        'OVSR_FAKE_ACP_SCENARIO',
        JSON.stringify({ promptReplyText: 'win cmd ok' }),
      );
      const cmdDriver = createAgyAcpDriver({
        baseTempDir: baseTemp,
        executable: 'agy',
        resolveExe: (cmd) =>
          path.join(binDir, `${cmd}.cmd`),
        baseEnv: cmdEnv,
      });
      const probe = await cmdDriver.probe!();
      assert.equal(probe.available, true);
      assert.ok(probe.exe?.toLowerCase().endsWith('agy.cmd'));
      const cmdOut = await (await cmdDriver.start(ctx({ runId: 'run-win-cmd', cwd: workDir }))).wait();
      assert.equal(cmdOut.status, 'completed');
      assert.equal(cmdOut.reportText, 'win cmd ok');
    }

    // 5. 仅传 sessionKey='agy-dir:<caseId>:m<slot>'（不传 keepSessionDir/memberSlot）：
    //    续聊目录缺失必报 resume_failed 且不重建；既有持久目录完结与失败均绝不误删
    const onlyKeyMissingDir = computePersistentGeminiDir(baseTemp, 'case-only-key', 2);
    const keyDriver = makeFakeDriver(baseTemp, { promptReplyText: 'persist ok' });
    const keyMissOut = await (
      await keyDriver.start(
        ctx({
          runId: 'run-key-miss',
          caseId: 'case-only-key',
          cwd: workDir,
          sessionKey: 'agy-dir:case-only-key:m2',
          resumeSessionId: 'sess-prev',
        }),
      )
    ).wait();
    assert.equal(keyMissOut.status, 'blocked');
    assert.equal(keyMissOut.reason, 'resume_failed');
    assert.equal(keyMissOut.preStartBlocked, true);
    assert.equal(fs.existsSync(onlyKeyMissingDir), false, '仅传 agy-dir sessionKey 续聊缺目录严禁重建空目录');

    fs.mkdirSync(onlyKeyMissingDir, { recursive: true });
    const markerFile = path.join(onlyKeyMissingDir, 'state.marker');
    fs.writeFileSync(markerFile, 'keep-me', 'utf8');
    const keyOkOut = await (
      await keyDriver.start(
        ctx({
          runId: 'run-key-ok',
          caseId: 'case-only-key',
          cwd: workDir,
          sessionKey: 'agy-dir:case-only-key:m2',
          resumeSessionId: 'sess-prev',
        }),
      )
    ).wait();
    assert.equal(keyOkOut.status, 'completed');
    assert.equal(fs.existsSync(markerFile), true, '仅传 agy-dir sessionKey 的持久目录完结后绝不可被误删');

    // 6. 同一检出子目录（提供 cwdRel）引用来源（来源 checkoutRoot 为仓库根目录）不应误报 source_checkout_mismatch
    const repoSubDir = path.join(workDir, 'packages', 'drivers');
    const runsDir = path.join(dir, 'runs-v4');
    fs.mkdirSync(repoSubDir, { recursive: true });
    fs.mkdirSync(path.join(runsDir, 'run-root-src'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run-root-src', 'report.md'), 'upstream from root', 'utf8');
    const subDirDriver = createAgyAcpDriver({
      baseTempDir: baseTemp,
      stopBudgetMs: 2_500,
      resolveSourceRun: (id) =>
        id === 'run-root-src'
          ? { runId: 'run-root-src', status: 'completed', checkoutRoot: workDir, runsDir }
          : null,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: {
          ...env,
          OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: 'subdir source ok' }),
        },
      }),
    });
    const subDirOut = await (
      await subDirDriver.start(
        ctx({
          runId: 'run-subdir-src',
          cwd: repoSubDir,
          cwdRel: 'packages/drivers',
          sourceRunId: 'run-root-src',
          sourceMode: 'default',
          runsDir,
        }),
      )
    ).wait();
    assert.equal(subDirOut.status, 'completed');
    assert.equal(subDirOut.reportText, 'subdir source ok');

    // 7. 真实 Git 仓库子目录直连 + 传入 cwdRel，且上游仅以 git: checkoutKey 标识 -> probeWorkspace 精准命中绝不误报 source_checkout_mismatch
    const gitRepo = path.join(dir, 'real-git-repo');
    const gitSub = path.join(gitRepo, 'packages', 'drivers');
    fs.mkdirSync(gitSub, { recursive: true });
    execFileSync('git', ['-C', gitRepo, 'init'], { windowsHide: true });
    const repoProbe = await probeWorkspace(gitRepo);
    assert.equal(repoProbe.gitState, 'git');
    const gitSubDriver = createAgyAcpDriver({
      baseTempDir: baseTemp,
      stopBudgetMs: 2_500,
      resolveSourceRun: (id) =>
        id === 'run-git-key-src'
          ? { runId: 'run-git-key-src', status: 'completed', checkoutKey: repoProbe.checkoutKey, runsDir }
          : null,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: {
          ...env,
          OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: 'real git key ok' }),
        },
      }),
    });
    fs.mkdirSync(path.join(runsDir, 'run-git-key-src'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run-git-key-src', 'report.md'), 'from git key', 'utf8');
    const gitSubOut = await (
      await gitSubDriver.start(
        ctx({
          runId: 'run-git-sub',
          cwd: gitSub,
          cwdRel: 'packages/drivers',
          sourceRunId: 'run-git-key-src',
          sourceMode: 'default',
          runsDir,
        }),
      )
    ).wait();
    assert.equal(gitSubOut.status, 'completed');
    assert.equal(gitSubOut.reportText, 'real git key ok');
  } finally {
    cleanupDir(dir);
  }
});

test('Wave 1.1–1.3 集成回归：假阳性拒绝后零子 Run、session/resume 挂入 ovsr-peer 形态 ① 放行与写轮空回区分', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w1-int-'));
  const repoDir = path.join(dir, 'repo');
  const baseTemp = path.join(dir, 'wt-base');
  const markerPath = path.join(dir, 'peer-mcp-called.marker');
  const dummyPeerScript = path.join(dir, 'dummy-peer.mjs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    dummyPeerScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const marker = ${JSON.stringify(markerPath)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "ovsr-peer" } } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      '    fs.writeFileSync(marker, JSON.stringify(msg.params), "utf8");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { structuredContent: { ok: true, data: { reply: "RESUMED_PEER_OK" } } } }) + "\\n");',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );

  try {
    // 1. 仅传 title:'ovsr-peer/ask_peer' -> 被 reject_once 拒绝，fake-acp-worker 绝不可再调 MCP（零子 Run）
    const deniedDriver = makeFakeDriver(baseTemp, {
      promptMode: 'inline_peer_ask',
      peerAskTarget: 'advisor',
      peerAskQuestion: 'title only must be rejected',
      peerPermissionToolCall: {
        toolCallId: 'tc-title-only',
        title: 'ovsr-peer/ask_peer',
        rawInput: { to: 'advisor', question: 'title only must be rejected' },
      },
    });
    const deniedOut = await (
      await deniedDriver.start(
        ctx({
          runId: 'run-title-only-deny',
          cwd: repoDir,
          access: 'read',
          purpose: 'consult',
          mcpServers: [{ name: 'ovsr-peer', command: process.execPath, args: [dummyPeerScript] }],
          peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['advisor'] },
        }),
      )
    ).wait();
    assert.equal(deniedOut.status, 'completed');
    assert.equal(deniedOut.reportText, 'INLINE_PEER_DENIED');
    assert.equal(fs.existsSync(markerPath), false, '权限被拒后绝不可触发 MCP 子调用（零子 Run）');
    assert.ok(((deniedOut.result?.['warnings'] as string[]) ?? []).some((w) => w.startsWith('permission_denied:')));

    // 2. session/resume 挂入 ovsr-peer MCP + 实证形态 ①（call_mcp_tool + kind:execute）-> allow_once 且成功收到答复
    const resumedDriver = makeFakeDriver(baseTemp, {
      promptMode: 'inline_peer_ask',
      peerAskTarget: 'advisor',
      peerAskQuestion: 'resumed inline peer check',
    });
    const resumedOut = await (
      await resumedDriver.start(
        ctx({
          runId: 'run-resume-peer-ok',
          cwd: repoDir,
          access: 'read',
          purpose: 'consult',
          resumeSessionId: 'sess-prev-blind',
          mcpServers: [{ name: 'ovsr-peer', command: process.execPath, args: [dummyPeerScript] }],
          peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['advisor'] },
        }),
      )
    ).wait();
    assert.equal(resumedOut.status, 'completed');
    assert.equal(resumedOut.bindingPatch?.['sessionResumed'], true, '必须真实走 session/resume 路径而非冷启');
    assert.equal(resumedOut.reportText, 'INLINE_PEER_OK::RESUMED_PEER_OK');
    assert.equal(fs.existsSync(markerPath), true, 'session/resume 挂入 ovsr-peer 并获 allow_once 后应实际调用 MCP');

    // 3. 写轮空回统一由 Sidecar 权威冻结依据（reviewBasis）裁决（AGY + Hermes 同口径）
    execFileSync('git', ['-C', repoDir, 'init'], { windowsHide: true });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { windowsHide: true });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { windowsHide: true });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', '.'], { windowsHide: true });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { windowsHide: true });

    const wtMgr = createWorktreeManager({ baseTempDir: baseTemp });
    const directOut = await (
      await makeFakeDriver(baseTemp, { promptReplyText: '' }).start(
        ctx({ runId: 'run-direct-empty', cwd: repoDir, access: 'write', purpose: 'implement' }),
      )
    ).wait();
    assert.equal(directOut.status, 'failed');
    assert.equal(directOut.reason, 'empty_output');

    const wtChanged = await wtMgr.createWorktree({ repoCwd: repoDir, nameHint: 'empty-with-code' });
    const deferredAgyOut = await (
      await makeFakeDriver(baseTemp, {
        promptReplyText: '',
        writeFiles: { 'app.ts': 'export const v = 2;\n' },
      }).start(
        ctx({
          runId: 'run-wt-silent-code',
          cwd: wtChanged.worktreeCwd,
          access: 'write',
          purpose: 'rework',
          worktree: wtChanged,
        }),
      )
    ).wait();
    assert.equal(deferredAgyOut.status, 'completed');
    assert.equal(deferredAgyOut.deferredEmptyOutputCheck, true);

    const baseCurrent = { sendState: 'bound' as const, startedAt: '2026-12-27T00:00:00.000Z', turnId: null };
    // 3a. 真实冻结变动（hasChanges=true）-> 放行供返工推进
    const withChangesSettled = resolveOutcomeSettlement({
      current: baseCurrent,
      outcome: deferredAgyOut,
      recordedStopEvidence: undefined,
      artifactPath: null,
      artifactWriteFailed: false,
      reviewBasis: { kind: 'frozen', filesPath: 'files.json', diffPath: 'diff.patch', hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0 },
    });
    assert.equal(withChangesSettled.effectiveStatus, 'completed');

    // 3b. 返工复用上版工作树但相对前版零新增变更（hasChanges=false）-> 权威拦截 failed/empty_output（P1-2）
    const unchangedReworkSettled = resolveOutcomeSettlement({
      current: baseCurrent,
      outcome: deferredAgyOut,
      recordedStopEvidence: undefined,
      artifactPath: null,
      artifactWriteFailed: false,
      reviewBasis: { kind: 'frozen', filesPath: 'files.json', diffPath: 'diff.patch', hasChanges: false, changedCount: 0, addedCount: 0, deletedCount: 0, comparedToRunId: 'run-prev' },
    });
    assert.equal(unchangedReworkSettled.effectiveStatus, 'failed');
    assert.equal(unchangedReworkSettled.effectiveReason, 'empty_output');
    assert.equal(unchangedReworkSettled.resultPayload['originalStatus'], 'completed');
    assert.equal(unchangedReworkSettled.resultPayload['originalReason'], 'end_turn');

    // 3c. 冻结检查失败（unavailable）+ 空回 -> 绝不静默放行，落 failed/empty_output（P1-2）
    const unavailableSettled = resolveOutcomeSettlement({
      current: baseCurrent,
      outcome: deferredAgyOut,
      recordedStopEvidence: undefined,
      artifactPath: null,
      artifactWriteFailed: false,
      reviewBasis: { kind: 'unavailable', reason: 'freeze_failed' },
    });
    assert.equal(unavailableSettled.effectiveStatus, 'failed');
    assert.equal(unavailableSettled.effectiveReason, 'empty_output');

    // 3d. Hermes 隔离写轮空回同样走延后裁决并在零改动时落 failed/empty_output（P1-1）
    const wtHermes = await wtMgr.createWorktree({ repoCwd: repoDir, nameHint: 'hermes-empty' });
    const hermesDriver = createHermesAcpDriver({
      stopBudgetMs: 2_500,
      resolveExe: () => process.execPath,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: '' }) },
      }),
    });
    const hermesDeferredOut = await (
      await hermesDriver.start(
        ctx({
          runId: 'run-hermes-wt-empty',
          cwd: wtHermes.worktreeCwd,
          access: 'write',
          purpose: 'rework',
          worktree: wtHermes,
        }),
      )
    ).wait();
    assert.equal(hermesDeferredOut.deferredEmptyOutputCheck, true);
    const hermesNoChangeSettled = resolveOutcomeSettlement({
      current: baseCurrent,
      outcome: hermesDeferredOut,
      recordedStopEvidence: undefined,
      artifactPath: null,
      artifactWriteFailed: false,
      reviewBasis: { kind: 'frozen', filesPath: 'files.json', diffPath: 'diff.patch', hasChanges: false, changedCount: 0, addedCount: 0, deletedCount: 0 },
    });
    assert.equal(hermesNoChangeSettled.effectiveStatus, 'failed');
    assert.equal(hermesNoChangeSettled.effectiveReason, 'empty_output');
  } finally {
    cleanupDir(dir);
  }
});
