// tests/system/gate2-bundle-acp.test.ts — Gate 2 系统测试：仓外零 node_modules 静态包全链路（agy-acp + 8s 停稳 + worktrees + reuse）

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import { readRuntimeState } from '@ovsr/platform';
import { createIsolatedOfflineEnv, formatWinNodeScriptCmd } from '../support/test-env.ts';
import { makeRealTempDir } from '../support/test-fs.ts';
import {
  createStdioJsonRpcClient,
  killAndWaitChild,
  runTeardown,
  stopDetachedSidecarByDataDir,
  type StdioJsonRpcClient,
} from '../support/test-process.ts';
import { waitUntil } from '../support/test-wait.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build.ts');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return binDir;
}

function initTempGitRepo(repoDir: string): string {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'notes.md'), 'init\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'api-contract.md'), '# API Contract\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'shot.png'), TINY_PNG);
  const git = (args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  git(['init']);
  git(['config', 'user.email', 'bundle@example.com']);
  git(['config', 'user.name', 'Bundle Test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return git(['rev-parse', 'HEAD']);
}

test('Gate 2 系统闭环：仓外零 node_modules 静包启动 run-mcp.mjs + run-sidecar.mjs，通过 PATH 包装 agy 走 100% 真实生产路径', async () => {
  const bundleRoot = makeRealTempDir('ovsr-gate2-bundle-');
  const pluginDataDir = path.join(bundleRoot, 'plugin-data');
  const tempDir = path.join(bundleRoot, 'tmp');
  const repoDir = path.join(bundleRoot, 'sample-git-repo');
  fs.mkdirSync(tempDir, { recursive: true });
  initTempGitRepo(repoDir);

  const binDir = createFakeAgyBinDir(bundleRoot);
  const scenarioFile = path.join(bundleRoot, 'scenario.json');
  const logSingle = path.join(bundleRoot, 'log-single.json');
  const logResume = path.join(bundleRoot, 'log-resume.json');
  const logWorktree = path.join(bundleRoot, 'log-worktree.json');
  const logReuse = path.join(bundleRoot, 'log-reuse.json');
  const logStubborn = path.join(bundleRoot, 'log-stubborn.json');

  let sidecarPid: number | undefined;
  let mcpChild: ChildProcessWithoutNullStreams | undefined;
  let rpc: StdioJsonRpcClient | undefined;

  try {
    // 1. 仓外构建静态包并核验零 node_modules 与隔离边界
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--profile=next', `--out-dir=${bundleRoot}`],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    assert.equal(fs.existsSync(path.join(bundleRoot, 'node_modules')), false);
    const runMcpPath = path.join(bundleRoot, 'runtime', 'run-mcp.mjs');
    const runSidecarPath = path.join(bundleRoot, 'runtime', 'run-sidecar.mjs');
    const boardHtmlPath = path.join(bundleRoot, 'dist', 'board.html');
    assert.ok(fs.existsSync(runMcpPath));
    assert.ok(fs.existsSync(runSidecarPath));
    assert.ok(fs.statSync(boardHtmlPath).size < 10 * 1024 * 1024);

    const offlineEnv = createIsolatedOfflineEnv({
      rootDir: bundleRoot,
      extraBinDirs: [binDir],
      overrides: {
        OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile,
        TEMP: tempDir,
        TMP: tempDir,
        // 隔离 HOME 后 Git 无法读取宿主 ~/.gitconfig；仅在本次测试子进程中放行临时仓库与隔离工作树目录的所有权差异（S-1-5-32-544）
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '*',
      },
    });
    const childEnv = offlineEnv.env;

    mcpChild = spawn(
      process.execPath,
      [runMcpPath, '--profile=next', `--plugin-data=${pluginDataDir}`],
      { cwd: bundleRoot, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv },
    );
    rpc = createStdioJsonRpcClient(mcpChild, { defaultTimeoutMs: 25_000 });
    const activeRpc = rpc;

    activeRpc.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    });
    await activeRpc.waitResponse(1);

    // --- 场景 A：静态包 single 派发（entryPaths + imagePaths + Wire usageSummary + deliveredEntryPaths）---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logSingle,
        sessionNewId: 'bundle-sess-1',
        promptReplyText: 'bundle acp single ok',
        finalUsage: { inputTokens: 240, cachedReadTokens: 60, outputTokens: 45, totalTokens: 345 },
      }),
      'utf8',
    );

    const d1 = await activeRpc.callTool(2, 'overseer_dispatch', {
      requestId: 'req-bundle-acp-1',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: '仓外静包单发验证',
      projectPath: repoDir,
      entryPaths: ['src/app.ts', 'docs/api-contract.md'],
      imagePaths: ['shot.png'],
    });
    assert.equal(d1.structuredContent.ok, true);
    const { caseId: c1, runId: r1, waitId: w1 } = d1.structuredContent.data as {
      caseId: string;
      runId: string;
      waitId: string;
    };

    const rtState = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
    assert.ok(rtState);
    assert.equal(rtState.ipcMajor, IPC_MAJOR);
    sidecarPid = rtState.pid;

    const wait1 = await activeRpc.callTool(
      3,
      'overseer_wait',
      {
        targets: [{ kind: 'case', caseId: c1, waitId: w1 }],
        mode: 'all',
        timeoutSec: 15,
      },
      25_000,
    );
    assert.equal((wait1.structuredContent.data as { timedOut: boolean }).timedOut, false);

    const q1 = await activeRpc.callTool(4, 'overseer_query', { view: 'detail', runId: r1 });
    const detail1 = q1.structuredContent.data as {
      status: string;
      binding: Record<string, unknown>;
      result: Record<string, unknown>;
    };
    assert.equal(detail1.status, 'completed');
    assert.deepEqual(detail1.binding['deliveredEntryPaths'], ['src/app.ts', 'docs/api-contract.md']);
    const usage1 = detail1.result['usageSummary'] as Record<string, unknown>;
    assert.equal(usage1['source'], 'acp_wire');
    assert.equal(usage1['inputTokens'], 240);
    assert.equal('thoughtTokens' in usage1, false, '缺失用量字段严禁伪造为 0');

    const log1 = JSON.parse(fs.readFileSync(logSingle, 'utf8')) as {
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    const promptBlocks = log1.paramsByMethod['session/prompt']?.[0]?.['prompt'] as Array<Record<string, unknown>>;
    assert.ok(String(promptBlocks[0]?.['text']).includes('[必读契约与入口]\nsrc/app.ts\ndocs/api-contract.md'));
    assert.equal(promptBlocks[1]?.['type'], 'image');
    assert.equal(promptBlocks[1]?.['data'], TINY_PNG.toString('base64'));

    // --- 场景 B：session/resume 失败落 blocked/resume_failed + 退预算不降级 session/new ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({ logPath: logResume, resumeMode: 'rpc_error' }),
      'utf8',
    );
    const d2 = await activeRpc.callTool(5, 'overseer_dispatch', {
      requestId: 'req-bundle-resume-fail',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'bundle resume fail',
      projectPath: repoDir,
      resumeSessionId: 'stale-sess-id',
    });
    const { caseId: c2, runId: r2, waitId: w2 } = d2.structuredContent.data as {
      caseId: string;
      runId: string;
      waitId: string;
    };
    await activeRpc.callTool(
      6,
      'overseer_wait',
      {
        targets: [{ kind: 'case', caseId: c2, waitId: w2 }],
        mode: 'all',
        timeoutSec: 15,
      },
      25_000,
    );
    const q2Run = (await activeRpc.callTool(7, 'overseer_query', { view: 'status', runId: r2 })).structuredContent
      .data as { status: string; reason: string; sendState: string };
    const q2Case = (await activeRpc.callTool(8, 'overseer_query', { view: 'case_status', caseId: c2 }))
      .structuredContent.data as { state: string; remainingRuns: number };
    assert.equal(q2Run.status, 'blocked');
    assert.equal(q2Run.reason, 'resume_failed');
    assert.equal(q2Run.sendState, 'none');
    assert.equal(q2Case.state, 'waiting');
    assert.equal(q2Case.remainingRuns, 0);
    const log2 = JSON.parse(fs.readFileSync(logResume, 'utf8')) as { methods: string[] };
    assert.equal(log2.methods.includes('session/new'), false);

    // --- 场景 C：worktree + scope 裁剪 + ReviewBasis=frozen + reuse 不另建新树 ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logWorktree,
        sessionNewId: 'bundle-wt-1',
        promptReplyText: 'bundle worktree changes',
        writeFiles: {
          'src/app.ts': 'export const x = 2;\n',
          'src/new.ts': 'export const y = 3;\n',
          'docs/notes.md': 'outside scope\n',
        },
      }),
      'utf8',
    );
    const d3 = await activeRpc.callTool(9, 'overseer_dispatch', {
      requestId: 'req-bundle-wt-1',
      adapter: 'agy-acp',
      purpose: 'implement',
      isolation: 'worktree',
      scope: ['src'],
      brief: 'bundle worktree task',
      projectPath: repoDir,
    });
    assert.equal(d3.structuredContent.ok, true, `d3 失败：${JSON.stringify(d3.structuredContent.error)}`);
    const { caseId: c3, runId: r3, waitId: w3 } = d3.structuredContent.data as {
      caseId: string;
      runId: string;
      waitId: string;
    };
    await activeRpc.callTool(
      10,
      'overseer_wait',
      {
        targets: [{ kind: 'case', caseId: c3, waitId: w3 }],
        mode: 'all',
        timeoutSec: 15,
      },
      25_000,
    );
    const q3 = (await activeRpc.callTool(11, 'overseer_query', { view: 'detail', runId: r3 })).structuredContent
      .data as {
      status: string;
      workspace: { id: string; kind: string };
      result: { reviewBasis: { kind: string; hasChanges: boolean; outOfScopeCount: number } };
    };
    assert.equal(q3.status, 'completed', `q3 失败详情：${JSON.stringify(q3)}`);
    assert.equal(q3.workspace.kind, 'worktree');
    assert.equal(q3.result.reviewBasis.kind, 'frozen');
    assert.equal(q3.result.reviewBasis.hasChanges, true);
    assert.equal(q3.result.reviewBasis.outOfScopeCount, 1);

    const wtDir = path.join(offlineEnv.tempDir, 'agy-overseer-next-worktrees');
    const wtListBefore = fs.readdirSync(wtDir).filter((n) => n.startsWith('wt-')).sort();
    assert.equal(wtListBefore.length, 1);

    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logReuse,
        sessionNewId: 'bundle-wt-reuse',
        promptReplyText: 'bundle reuse ok',
      }),
      'utf8',
    );
    const d4 = await activeRpc.callTool(12, 'overseer_dispatch', {
      requestId: 'req-bundle-wt-reuse',
      adapter: 'agy-acp',
      purpose: 'review',
      workspace: { mode: 'reuse', workspaceId: q3.workspace.id, scope: ['src'] },
      brief: 'bundle reuse check',
      projectPath: repoDir,
    });
    const { caseId: c4, waitId: w4 } = d4.structuredContent.data as { caseId: string; waitId: string };
    await activeRpc.callTool(
      13,
      'overseer_wait',
      {
        targets: [{ kind: 'case', caseId: c4, waitId: w4 }],
        mode: 'all',
        timeoutSec: 15,
      },
      25_000,
    );
    const wtListAfter = fs.readdirSync(wtDir).filter((n) => n.startsWith('wt-')).sort();
    assert.deepEqual(wtListAfter, wtListBefore, 'reuse 绝不另建工作树');

    // --- 场景 D：顽固 ACP 子进程经 overseer_stop 走 8s 停稳强杀落 unknown 留锁待 release ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logStubborn,
        sessionNewId: 'bundle-stubborn-1',
        promptMode: 'hang_stubborn',
      }),
      'utf8',
    );
    const d5 = await activeRpc.callTool(14, 'overseer_dispatch', {
      requestId: 'req-bundle-stubborn',
      adapter: 'agy-acp',
      purpose: 'implement',
      brief: 'stubborn process force stop',
      projectPath: repoDir,
      sessionKey: 'sess-bundle-stubborn',
    });
    const { runId: r5 } = d5.structuredContent.data as { caseId: string; runId: string };

    // 硬断言运行进入 running（prompt 已写入）后再触发强杀停稳
    let runningPollId = 100;
    await waitUntil(
      async () => {
        const st = (await activeRpc.callTool(runningPollId++, 'overseer_query', { view: 'status', runId: r5 }))
          .structuredContent.data as { status: string };
        return st.status === 'running';
      },
      { timeoutMs: 8_000, intervalMs: 30, label: `等待 Run ${r5} 进入 running 态` },
    );

    // 触发真实 8s 停稳（4s 优雅 + 强杀 -> unknown 留锁）
    const stop5 = await activeRpc.callTool(
      16,
      'overseer_stop',
      { requestId: 'req-stop-bundle-stubborn', runId: r5, reason: 'user_stop' },
      25_000,
    );
    assert.equal(stop5.structuredContent.ok, true);
    const stop5Data = stop5.structuredContent.data as { unresolvedRunIds: string[] };
    assert.deepEqual(stop5Data.unresolvedRunIds, [r5]);

    const wait5 = await activeRpc.callTool(
      17,
      'overseer_wait',
      { targets: [{ kind: 'run', runId: r5 }], mode: 'all', timeoutSec: 15 },
      25_000,
    );
    assert.equal(wait5.structuredContent.ok, true);

    const q5 = (await activeRpc.callTool(18, 'overseer_query', { view: 'status', runId: r5 })).structuredContent
      .data as {
      status: string;
      isUnresolvedUnknown: boolean;
      stopEvidence?: { forced?: boolean } | null;
    };
    assert.equal(q5.status, 'unknown');
    assert.equal(q5.isUnresolvedUnknown, true);
    assert.equal(q5.stopEvidence?.forced, true, '顽固子进程必须实证触发强杀 forced: true');

    // 未 release 前，同检出写被 BUSY 阻断
    const busyWrite = await activeRpc.callTool(19, 'overseer_dispatch', {
      requestId: 'req-bundle-blocked-by-unknown',
      adapter: 'agy-acp',
      purpose: 'implement',
      brief: 'should hit BUSY lock',
      projectPath: repoDir,
    });
    assert.equal(busyWrite.isError, true);
    assert.equal(busyWrite.structuredContent.error?.['code'], ERROR_CODES.BUSY);

    // 显式经统一 overseer_dispatch(action:'release', runId) 解锁占位
    const rel5 = await activeRpc.callTool(20, 'overseer_dispatch', {
      action: 'release',
      requestId: 'req-bundle-release-5',
      runId: r5,
    });
    assert.equal(rel5.structuredContent.ok, true);
    assert.deepEqual((rel5.structuredContent.data as { unresolvedRunIds: string[] }).unresolvedRunIds, []);
  } finally {
    const preStopFailures: Array<() => Promise<unknown>> = [];
    if (rpc) {
      try {
        await rpc.close();
      } catch (err) {
        preStopFailures.push(() => Promise.reject(err));
      }
    } else if (mcpChild) {
      try {
        await killAndWaitChild(mcpChild);
      } catch (err) {
        preStopFailures.push(() => Promise.reject(err));
      }
    }

    await runTeardown({
      stopProcesses: [
        ...preStopFailures,
        () =>
          stopDetachedSidecarByDataDir(pluginDataDir, {
            knownPid: sidecarPid,
            lazyStartAttempted: rpc?.hasSentToolCall() ?? false,
          }),
      ],
      removeDirs: [bundleRoot],
    });
  }
});
