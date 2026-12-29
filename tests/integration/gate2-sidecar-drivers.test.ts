// tests/integration/gate2-sidecar-drivers.test.ts — Gate 2 集成测试（Sidecar+Store+MCP+真实 agy-acp/worktrees/source-context 与 IPC 写后不重投）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { IpcClient, createRuntimeLayout } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv, formatWinNodeScriptCmd } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

// 最小合法 1x1 PNG 魔数字节
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(path.join(binDir, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
  }
  return binDir;
}

function withPrependedPath(binDir: string, extra?: Record<string, string>): Record<string, string | undefined> {
  const base = createNonWorkerEnv(extra);
  const currentPath = base['PATH'] ?? base['Path'] ?? process.env['PATH'] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  return { ...base, PATH: `${binDir}${sep}${currentPath}`, ...(process.platform === 'win32' ? { Path: `${binDir}${sep}${currentPath}` } : {}) };
}

function initTempGitRepo(repoDir: string): string {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'in.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'out.md'), '# original\n', 'utf8');
  const git = (args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['add', '.']);
  git(['commit', '-m', 'initial commit']);
  return git(['rev-parse', 'HEAD']);
}

async function callMcpTool(server: ReturnType<typeof createMcpServer>, id: number, name: string, args: Record<string, unknown>) {
  const resp = await server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(resp?.result, `工具 ${name} 应返回 result`);
  return resp.result as { isError?: boolean; structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> } };
}

async function waitForRunTerminal(sidecar: Awaited<ReturnType<typeof startSidecar>>, runId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = sidecar.store?.queryRunStatus(runId);
    if (st && st.status !== 'starting' && st.status !== 'running' && st.status !== 'stopping') return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待 Run ${runId} 终态超时`);
}

test('Store 契约：updateRunBinding 严禁改写 send_state 或写入 delivered*，markStarted 仅在发送确认后落账 delivered*', async () => {
  const store = await openStore(':memory:');
  try {
    const started = store.startCase({
      requestId: 'req-store-w2b-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/RepoW2B',
      frozenCwd: 'c:/repow2b',
      workspace: {
        cwd: 'C:/RepoW2B',
        checkoutRoot: 'C:/RepoW2B',
        checkoutKey: 'dir:c:/repow2b',
        repoKey: 'dir:c:/repow2b',
        cwdRel: '.',
        gitState: 'non_git',
      },
      title: 'w2b binding check',
      brief: 'verify binding accounting',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: '{"action":"start"}',
      entryPaths: ['AGENTS.md', 'docs/specs/drivers.md'],
      imagePaths: ['assets/shot.png'],
      scope: ['packages/drivers'],
      inputPayload: { brief: 'verify binding accounting', model: 'gemini-pro' },
    });

    const caseDetail = store.queryCaseDetail(started.caseId)!;
    assert.deepEqual(caseDetail.config['entryPaths'], ['AGENTS.md', 'docs/specs/drivers.md']);
    assert.deepEqual(caseDetail.config['imagePaths'], ['assets/shot.png']);
    assert.deepEqual(caseDetail.config['scope'], ['packages/drivers']);

    // onBound -> updateRunBinding：绝不改写 send_state，绝不写入 delivered*
    store.updateRunBinding({
      runId: started.runId,
      instanceId: 'sc-1',
      binding: {
        geminiDir: '/tmp/g1',
        sessionKey: 'agy-dir:case:m1',
        deliveredEntryPaths: ['MUST_BE_STRIPPED.md'],
        deliveredSourceRunId: 'run-leaked',
      },
    });
    const afterBound = store.queryRunDetail(started.runId)!;
    assert.equal(afterBound.sendState, 'none', 'onBound 严禁改写 send_state');
    assert.equal(afterBound.binding['geminiDir'], '/tmp/g1');
    assert.equal('deliveredEntryPaths' in afterBound.binding, false, 'onBound 严禁写入 delivered*');
    assert.equal('deliveredSourceRunId' in afterBound.binding, false, 'onBound 严禁写入 delivered*');

    // beforeSend -> markBeforeSend：同样严禁写入 delivered*
    store.markBeforeSend({
      runId: started.runId,
      instanceId: 'sc-1',
      binding: {
        acpSessionId: 'acp-1',
        deliveredEntryPaths: ['MUST_BE_STRIPPED.md'],
      },
    });
    const afterBeforeSend = store.queryRunDetail(started.runId)!;
    assert.equal(afterBeforeSend.sendState, 'bound');
    assert.equal('deliveredEntryPaths' in afterBeforeSend.binding, false, 'beforeSend 严禁写入 delivered*');

    // onStarted -> markStarted：发送确认后落账 delivered* 与成对 sessionKey + acpSessionId
    store.markStarted({
      runId: started.runId,
      instanceId: 'sc-1',
      activityText: 'prompt_sent',
      binding: {
        sessionKey: 'agy-dir:case:m1',
        acpSessionId: 'acp-1',
        deliveredEntryPaths: ['AGENTS.md', 'docs/specs/drivers.md'],
        deliveredSourceRunId: 'run-prev',
        deliveredSourceMode: 'changes',
      },
    });
    const afterStarted = store.queryRunDetail(started.runId)!;
    assert.deepEqual(afterStarted.binding['deliveredEntryPaths'], ['AGENTS.md', 'docs/specs/drivers.md']);
    assert.equal(afterStarted.binding['deliveredSourceRunId'], 'run-prev');
    assert.equal(afterStarted.binding['deliveredSourceMode'], 'changes');
    assert.equal(afterStarted.binding['sessionKey'], 'agy-dir:case:m1');
    assert.equal(afterStarted.binding['acpSessionId'], 'acp-1');
  } finally {
    store.close();
  }
});

test('Gate 2 接缝 1/2/4：真实 agy-acp 单发（entryPaths/imagePaths/Wire usageSummary/deliveredEntryPaths）、session/resume 失败退预算不降级、overseer_stop 停稳与 endTurn 锁存', async () => {
  const dir = makeTempDir('ovsr-gate2-acp-');
  const workspaceDir = path.join(dir, 'project');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const pngPath = path.join(workspaceDir, 'ui.png');
  fs.writeFileSync(pngPath, TINY_PNG);

  const binDir = createFakeAgyBinDir(dir);
  const scenarioFile = path.join(dir, 'scenario.json');
  const log1 = path.join(dir, 'acp-log-1.json');
  const log2 = path.join(dir, 'acp-log-2.json');
  const log3 = path.join(dir, 'acp-log-3.json');
  const log4 = path.join(dir, 'acp-log-4.json');

  const env = withPrependedPath(binDir, { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile });
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });

    // --- 接缝 1：真实 agy-acp 单发：entryPaths + imagePaths + Wire usageSummary（不伪造 0）+ direct ReviewBasis: live ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: log1,
        sessionNewId: 'acp-real-1',
        promptReplyText: 'single acp report body',
        emitUsageUpdates: [
          {
            used: 1200,
            _meta: { antigravity: { turnUsage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20 } } },
          },
        ],
        finalUsage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20, totalTokens: 120 },
      }),
      'utf8',
    );

    const d1 = await callMcpTool(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-g2-single-1',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: '检查核心契约',
      projectPath: workspaceDir,
      entryPaths: ['AGENTS.md', 'docs/specs/drivers.md'],
      imagePaths: ['ui.png'],
      scope: ['packages/drivers'],
      model: 'gemini-pro',
      thoughtLevel: 'high',
      mode: 'plan',
    });
    assert.equal(d1.structuredContent.ok, true);
    const { caseId: c1, runId: r1 } = d1.structuredContent.data as { caseId: string; runId: string };
    const st1 = await waitForRunTerminal(sidecar, r1);
    assert.equal(st1.status, 'completed');

    const detail1 = sidecar.store!.queryRunDetail(r1)!;
    assert.deepEqual(detail1.binding['deliveredEntryPaths'], ['AGENTS.md', 'docs/specs/drivers.md']);
    assert.equal(detail1.binding['acpSessionId'], 'acp-real-1');
    const usage = detail1.result?.['usageSummary'] as Record<string, unknown>;
    assert.ok(usage);
    assert.equal(usage['source'], 'acp_wire');
    assert.equal(usage['inputTokens'], 100);
    assert.equal(usage['cachedReadTokens'], 0, '真实 0 必须保留');
    assert.equal('cachedWriteTokens' in usage, false, '缺失字段严禁伪造为 0');
    assert.equal('thoughtTokens' in usage, false, '缺失字段严禁伪造为 0');
    assert.ok(Array.isArray(detail1.result?.['toolEvents']));
    assert.ok(detail1.result?.['config']);
    const rb1 = detail1.result?.['reviewBasis'] as Record<string, unknown>;
    assert.equal(rb1['kind'], 'live', 'direct 模式必须交付 ReviewBasis: live');

    const parsedLog1 = JSON.parse(fs.readFileSync(log1, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    const promptParams = parsedLog1.paramsByMethod['session/prompt']?.[0];
    assert.ok(promptParams);
    const blocks = promptParams['prompt'] as Array<Record<string, unknown>>;
    assert.equal(blocks[0]?.['type'], 'text');
    const promptText = String(blocks[0]?.['text'] ?? '');
    assert.ok(promptText.includes('[必读契约与入口]\nAGENTS.md\ndocs/specs/drivers.md'));
    assert.equal(blocks[1]?.['type'], 'image');
    assert.equal(blocks[1]?.['mimeType'], 'image/png');
    assert.equal(blocks[1]?.['data'], TINY_PNG.toString('base64'));
    assert.equal(String(blocks[1]?.['data']).startsWith('data:'), false);

    // --- 接缝 2：session/resume 失败 -> blocked/resume_failed + preStartBlocked + 退预算 + 严禁降级 session/new ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: log2,
        resumeMode: 'rpc_error',
      }),
      'utf8',
    );

    const d2 = await callMcpTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-g2-resume-fail',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'resume should fail cleanly',
      projectPath: workspaceDir,
      resumeSessionId: 'expired-sess-999',
      entryPaths: ['AGENTS.md'],
    });
    assert.equal(d2.structuredContent.ok, true);
    const { caseId: c2, runId: r2 } = d2.structuredContent.data as { caseId: string; runId: string };
    const st2 = await waitForRunTerminal(sidecar, r2);
    assert.equal(st2.status, 'blocked');
    assert.equal(st2.reason, 'resume_failed');
    assert.equal(st2.sendState, 'none', 'preStartBlocked 严禁改写 send_state');
    assert.equal(sidecar.store!.queryCaseStatus(c2)?.state, 'waiting', 'V6 Worker 启前阻断必须停靠 waiting 保留排查而非自动退役');
    assert.equal(sidecar.store!.queryCaseStatus(c2)?.remainingRuns, 0, 'V6 Worker 使用哨兵 remainingRuns=0');
    const detail2 = sidecar.store!.queryRunDetail(r2)!;
    assert.equal('deliveredEntryPaths' in detail2.binding, false, '未确认发送绝不写 deliveredEntryPaths');

    const parsedLog2 = JSON.parse(fs.readFileSync(log2, 'utf8')) as { methods: string[] };
    assert.equal(parsedLog2.methods.includes('session/resume'), true);
    assert.equal(parsedLog2.methods.includes('session/new'), false, 'resume 失败严禁降级 session/new');

    // --- 接缝 2B：session/new 缺失 model 选项 -> blocked/model_unavailable + preStartBlocked + 退预算 + 零 delivery/零 prompt ---
    const log2b = path.join(dir, 'acp-log-2b.json');
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: log2b,
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] }],
        promptReplyText: '⚠ failed to construct executor: plan model not specified; you must specify a valid model',
      }),
      'utf8',
    );
    const d2b = await callMcpTool(mcp, 21, 'overseer_dispatch', {
      requestId: 'req-g2-model-unavailable',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'missing model should block pre-send',
      projectPath: workspaceDir,
      model: 'claude-opus-5-5',
      entryPaths: ['AGENTS.md'],
    });
    assert.equal(d2b.structuredContent.ok, true);
    const { caseId: c2b, runId: r2b } = d2b.structuredContent.data as { caseId: string; runId: string };
    const st2b = await waitForRunTerminal(sidecar, r2b);
    assert.equal(st2b.status, 'blocked');
    assert.equal(st2b.reason, 'model_unavailable');
    assert.equal(st2b.sendState, 'none', 'model_unavailable 属于启前阻断，严禁改写 send_state');
    const c2bSt = sidecar.store!.queryCaseStatus(c2b)!;
    assert.equal(c2bSt.state, 'waiting');
    assert.equal(c2bSt.exit?.exitClass, 'fault');
    assert.equal(c2bSt.exit?.reason, 'run_blocked');
    assert.equal(c2bSt.remainingRuns, 0, 'V6 Worker 使用哨兵 remainingRuns=0');
    const detail2b = sidecar.store!.queryRunDetail(r2b)!;
    assert.equal('deliveredEntryPaths' in detail2b.binding, false, '启前阻断严禁落账 deliveredEntryPaths');
    assert.ok(((detail2b.result?.['warnings'] as string[] | undefined) ?? []).includes('config_option_missing:model'));
    const c2bDetail = sidecar.store!.queryCaseDetail(c2b)!;
    assert.equal(c2bDetail.posts.some((p) => p.kind === 'delivery'), false, '启前阻断严禁产生假 delivery 帖');
    const parsedLog2b = JSON.parse(fs.readFileSync(log2b, 'utf8')) as { methods: string[] };
    assert.equal(parsedLog2b.methods.includes('session/prompt'), false, '缺失 model 时严禁发送 session/prompt');

    // --- 接缝 4A：真实可控 ACP 子进程经 overseer_stop 优雅取消 ---
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: log3,
        sessionNewId: 'acp-cancel-1',
        promptMode: 'hang_cancel_ok',
      }),
      'utf8',
    );
    const d3 = await callMcpTool(mcp, 3, 'overseer_dispatch', {
      requestId: 'req-g2-stop-graceful',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'graceful stop test',
      projectPath: workspaceDir,
    });
    const { runId: r3 } = d3.structuredContent.data as { runId: string };
    const runStartDeadline = Date.now() + 5_000;
    while (Date.now() < runStartDeadline) {
      if (sidecar.store!.queryRunStatus(r3)?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const stop3 = await callMcpTool(mcp, 4, 'overseer_stop', {
      requestId: 'req-stop-g2-graceful',
      runId: r3,
      reason: 'user_cancelled',
    });
    assert.equal(stop3.structuredContent.ok, true);
    const stop3Data = stop3.structuredContent.data as { stoppedRunIds: string[]; unresolvedRunIds: string[] };
    assert.deepEqual(stop3Data.stoppedRunIds, [r3]);
    assert.deepEqual(stop3Data.unresolvedRunIds, []);
    const st3 = await waitForRunTerminal(sidecar, r3);
    assert.equal(st3.status, 'cancelled');
    assert.equal(st3.stopEvidence?.protocolStop, true);

    // --- 接缝 4B：endTurnReceived 在途锁存竞态（end_turn 发出但子进程未退出窗口内到达含危险 reason='stdin_error' 的 stop，严禁发 session/cancel 或覆写产物）---
    const endTurnMarker = path.join(dir, 'end-turn-marker.txt');
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: log4,
        sessionNewId: 'acp-endturn-1',
        promptReplyText: 'protected end_turn deliverable',
        closeDelayMs: 300,
        endTurnMarkerPath: endTurnMarker,
      }),
      'utf8',
    );
    const d4 = await callMcpTool(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-g2-endturn',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'end_turn latch protection',
      projectPath: workspaceDir,
    });
    const { runId: r4 } = d4.structuredContent.data as { runId: string };
    // 等待 worker 刚发出 end_turn 但仍在等待 closeDelayMs 退出的真实在途窗口
    const markerDeadline = Date.now() + 5_000;
    while (!fs.existsSync(endTurnMarker) && Date.now() < markerDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.existsSync(endTurnMarker), true, '应观测到 end_turn 标记');
    await new Promise((r) => setTimeout(r, 25));

    const lateStop = await callMcpTool(mcp, 6, 'overseer_stop', {
      requestId: 'req-stop-late-4',
      runId: r4,
      reason: 'stdin_error',
    });
    assert.equal(lateStop.structuredContent.ok, true);
    const st4 = await waitForRunTerminal(sidecar, r4);
    assert.equal(st4.status, 'completed', '在途 end_turn 锁存后晚到 stop（即便 reason=stdin_error）绝不能覆写完成态');
    const detail4 = sidecar.store!.queryRunDetail(r4)!;
    assert.equal(detail4.result?.['endTurnReceived'], true);
    const art4 = String(detail4.result?.['artifactPath'] ?? '');
    assert.equal(fs.readFileSync(art4, 'utf8'), 'protected end_turn deliverable');
    const parsedLog4 = JSON.parse(fs.readFileSync(log4, 'utf8')) as { methods: string[] };
    assert.equal(parsedLog4.methods.includes('session/cancel'), false, 'endTurnReceived 锁存后严禁再发 session/cancel');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 2 接缝 3：真实 HTTP IPC 写请求发出后遭遇断线与超时严禁自动重投（计数精确为 1 + WRITE_UNCERTAIN + query(request) 核实）', async () => {
  const dir = makeTempDir('ovsr-gate2-ipc-');
  const workspaceDir = path.join(dir, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  let probeDelayMs = 0;
  const fakeRegistry = new DriverRegistry().registerAdapter(createFakeDriver({ id: 'fake' }));
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: fakeRegistry,
    env,
    probeWorkspaceFn: async (cwd) => {
      if (probeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, probeDelayMs));
      }
      const key = `dir:${cwd.replaceAll('\\', '/').toLowerCase()}`;
      return { cwd, checkoutRoot: cwd, checkoutKey: key, repoKey: key, cwdRel: '.', gitState: 'non_git' };
    },
  });

  // 透明转发到真实 Sidecar 的计数代理，精确记录真实到达 Sidecar 的 HTTP 写请求次数
  let proxyMode: 'passthrough' | 'drop_after_sidecar_reply' = 'passthrough';
  let forwardedWriteCount = 0;
  let lastSidecarReplyPromise: Promise<void> = Promise.resolve();

  const proxy = http.createServer((clientReq, clientRes) => {
    const chunks: Buffer[] = [];
    clientReq.on('data', (c: Buffer) => chunks.push(c));
    clientReq.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      if (clientReq.method === 'POST' && clientReq.url === '/v1/call') {
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8')) as { op?: string };
          if (parsed.op === 'dispatch') {
            forwardedWriteCount += 1;
          }
        } catch {
          // 忽略解析失败
        }
      }

      let resolveReply!: () => void;
      lastSidecarReplyPromise = new Promise<void>((r) => {
        resolveReply = r;
      });

      const upstream = http.request(
        {
          host: '127.0.0.1',
          port: sidecar.runtime.port,
          method: clientReq.method,
          path: clientReq.url,
          headers: {
            ...clientReq.headers,
            host: `127.0.0.1:${sidecar.runtime.port}`,
          },
        },
        (upRes) => {
          const upChunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => upChunks.push(c));
          upRes.on('end', () => {
            resolveReply();
            if (proxyMode === 'drop_after_sidecar_reply') {
              clientReq.socket.destroy();
              return;
            }
            if (!clientRes.writableEnded && !clientReq.socket.destroyed) {
              clientRes.writeHead(upRes.statusCode ?? 500, upRes.headers);
              clientRes.end(Buffer.concat(upChunks));
            }
          });
        },
      );
      upstream.on('error', () => {
        resolveReply();
        clientReq.socket.destroy();
      });
      upstream.end(bodyBuf);
    });
  });

  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
  const proxyAddr = proxy.address();
  assert.ok(proxyAddr && typeof proxyAddr !== 'string');

  try {
    // --- 3A：写请求发出后超时 -> WRITE_UNCERTAIN(retryable: false)，真实 Sidecar 仅收 1 次，reconnect=0，凭原 requestId 核实 ---
    forwardedWriteCount = 0;
    probeDelayMs = 260;
    proxyMode = 'passthrough';
    let reconnectCalls = 0;
    const makeReconnect = () => async () => {
      reconnectCalls += 1;
      return { host: '127.0.0.1', port: sidecar.runtime.port, expectedInstanceId: sidecar.runtime.instanceId, expectedProfile: 'next' as const };
    };

    const timeoutClient = new IpcClient({
      host: '127.0.0.1',
      port: proxyAddr.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 80,
      reconnect: makeReconnect(),
    });
    await assert.rejects(
      () => timeoutClient.request({
        method: 'POST',
        path: '/v1/call',
        isWrite: true,
        body: { op: 'dispatch', input: { requestId: 'req-ipc-timeout-1', adapter: 'fake', purpose: 'consult', brief: 'timeout after send', projectPath: workspaceDir } },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.WRITE_UNCERTAIN && err.retryable === false,
    );
    await lastSidecarReplyPromise;
    assert.equal(forwardedWriteCount, 1, '超时写请求严禁自动重投，Sidecar 计数必须精确为 1');
    assert.equal(reconnectCalls, 0, 'WRITE_UNCERTAIN 严禁触发 reconnect');

    const directClient = new IpcClient({ host: '127.0.0.1', port: sidecar.runtime.port, expectedInstanceId: sidecar.runtime.instanceId, expectedProfile: 'next' });
    const verifiedTimeout = await directClient.request<{ ok: boolean; data: { requestId: string; receipt: { accepted: boolean } } }>({
      method: 'POST', path: '/v1/call', isWrite: false, body: { op: 'query', input: { view: 'request', requestId: 'req-ipc-timeout-1' } },
    });
    assert.equal(verifiedTimeout.statusCode, 200);
    assert.equal(verifiedTimeout.body.data.requestId, 'req-ipc-timeout-1');
    assert.equal(verifiedTimeout.body.data.receipt.accepted, true);

    // --- 3B：写请求发出后断线 -> WRITE_UNCERTAIN(retryable: false)，真实 Sidecar 仅收 1 次，reconnect=0，凭原 requestId 核实 ---
    forwardedWriteCount = 0;
    probeDelayMs = 0;
    proxyMode = 'drop_after_sidecar_reply';
    reconnectCalls = 0;

    const disconnectClient = new IpcClient({
      host: '127.0.0.1',
      port: proxyAddr.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 3_000,
      reconnect: makeReconnect(),
    });
    await assert.rejects(
      () => disconnectClient.request({
        method: 'POST',
        path: '/v1/call',
        isWrite: true,
        body: { op: 'dispatch', input: { requestId: 'req-ipc-disconnect-1', adapter: 'fake', purpose: 'consult', brief: 'disconnect after send', projectPath: workspaceDir } },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.WRITE_UNCERTAIN && err.retryable === false,
    );
    await lastSidecarReplyPromise;
    assert.equal(forwardedWriteCount, 1, '断线写请求严禁自动重投，Sidecar 计数必须精确为 1');
    assert.equal(reconnectCalls, 0, 'WRITE_UNCERTAIN 严禁触发 reconnect');

    const verifiedDisconnect = await directClient.request<{ ok: boolean; data: { requestId: string; receipt: { accepted: boolean } } }>({
      method: 'POST', path: '/v1/call', isWrite: false, body: { op: 'query', input: { view: 'request', requestId: 'req-ipc-disconnect-1' } },
    });
    assert.equal(verifiedDisconnect.statusCode, 200);
    assert.equal(verifiedDisconnect.body.data.requestId, 'req-ipc-disconnect-1');
    assert.equal(verifiedDisconnect.body.data.receipt.accepted, true);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 2 接缝 5：真实 Git 临时仓走 worktree 建树（落 layout.worktreesDir）、scope 裁剪与 outOfScope 披露、ReviewBasis=frozen、reuse 原树重挂与 sourceMode=changes', async () => {
  const dir = makeTempDir('ovsr-gate2-git-');
  const repoDir = path.join(dir, 'repo');
  const baseCommit = initTempGitRepo(repoDir);

  const binDir = createFakeAgyBinDir(dir);
  const scenarioFile = path.join(dir, 'scenario.json');
  const logWt1 = path.join(dir, 'wt-log-1.json');
  const logReuse = path.join(dir, 'wt-log-reuse.json');

  const env = withPrependedPath(binDir, { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile });
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    env,
  });

  try {
    const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 25 });

    // 1. isolation='worktree' + scope=['src']：在工作树内改动 src/in.ts、新增 src/added.ts 并改动范围外 docs/out.md
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logWt1,
        sessionNewId: 'acp-wt-1',
        promptReplyText: 'implemented feature inside worktree',
        writeFiles: {
          'src/in.ts': 'export const v = 2;\n',
          'src/added.ts': 'export const added = true;\n',
          'docs/out.md': '# modified out of scope\n',
        },
      }),
      'utf8',
    );

    const dWt = await callMcpTool(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-g2-wt-1',
      adapter: 'agy-acp',
      purpose: 'implement',
      isolation: 'worktree',
      scope: ['src'],
      brief: 'edit src files in isolated worktree',
      projectPath: repoDir,
    });
    assert.equal(dWt.structuredContent.ok, true);
    const { runId: wtRunId } = dWt.structuredContent.data as { runId: string };
    const wtStatus = await waitForRunTerminal(sidecar, wtRunId);
    assert.equal(wtStatus.status, 'completed');

    const wtDetail = sidecar.store!.queryRunDetail(wtRunId)!;
    assert.ok(wtDetail.workspace);
    assert.equal(wtDetail.workspace.kind, 'worktree');
    assert.equal(wtDetail.workspace.baseCommit, baseCommit);

    // 验证工作树落于 layout.worktreesDir 内且主仓工作区零污染
    const normWtRoot = wtDetail.workspace.checkoutRoot.replaceAll('\\', '/').toLowerCase();
    const normWtBase = layout.worktreesDir.replaceAll('\\', '/').toLowerCase();
    assert.ok(normWtRoot.startsWith(normWtBase), `工作树应落于 layout.worktreesDir：${normWtRoot}`);
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'in.ts'), 'utf8'), 'export const v = 1;\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'src', 'added.ts')), false);

    // 验证冻结归档、scope 裁剪与 outOfScope 披露、ReviewBasis.kind === 'frozen'
    const rb = wtDetail.result?.['reviewBasis'] as Record<string, unknown>;
    assert.equal(rb['kind'], 'frozen');
    assert.equal(rb['hasChanges'], true);
    assert.equal(rb['changedCount'], 1);
    assert.equal(rb['addedCount'], 1);
    assert.equal(rb['deletedCount'], 0);
    assert.equal(rb['outOfScopeCount'], 1);

    const filesJsonPath = String(rb['filesPath']);
    const diffPatchPath = String(rb['diffPath']);
    assert.ok(fs.existsSync(filesJsonPath));
    assert.ok(fs.existsSync(diffPatchPath));
    const manifest = JSON.parse(fs.readFileSync(filesJsonPath, 'utf8')) as {
      changed: string[];
      added: string[];
      deleted: string[];
      outOfScope: string[];
    };
    assert.deepEqual(manifest.changed, ['src/in.ts']);
    assert.deepEqual(manifest.added, ['src/added.ts']);
    assert.deepEqual(manifest.deleted, []);
    assert.deepEqual(manifest.outOfScope, ['docs/out.md']);
    const diffText = fs.readFileSync(diffPatchPath, 'utf8');
    assert.ok(diffText.includes('src/in.ts'));
    assert.equal(diffText.includes('docs/out.md'), false, 'diff.patch 必须按 scope 裁剪掉范围外文件');

    const wtEntriesBeforeReuse = fs
      .readdirSync(layout.worktreesDir)
      .filter((n) => n.startsWith('wt-'))
      .sort();
    assert.equal(wtEntriesBeforeReuse.length, 1);

    // 2. workspace: { mode: 'reuse', workspaceId, scope: ['src'] } + sourceRunId/sourceMode='changes'
    //    原树重挂绝不另建新树、绝不清理未提交改动，并加载上游冻结 changes 归档
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: logReuse,
        sessionNewId: 'acp-wt-reuse',
        promptReplyText: 'reviewed reused worktree with upstream changes',
      }),
      'utf8',
    );

    const dReuse = await callMcpTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-g2-wt-reuse',
      adapter: 'agy-acp',
      purpose: 'review',
      workspace: { mode: 'reuse', workspaceId: wtDetail.workspace.id, scope: ['src'] },
      sourceRunId: wtRunId,
      sourceMode: 'changes',
      brief: 'review existing worktree changes',
      projectPath: repoDir,
    });
    assert.equal(dReuse.structuredContent.ok, true);
    const { runId: reuseRunId } = dReuse.structuredContent.data as { runId: string };
    const reuseStatus = await waitForRunTerminal(sidecar, reuseRunId);
    assert.equal(reuseStatus.status, 'completed');

    const wtEntriesAfterReuse = fs
      .readdirSync(layout.worktreesDir)
      .filter((n) => n.startsWith('wt-'))
      .sort();
    assert.deepEqual(wtEntriesAfterReuse, wtEntriesBeforeReuse, 'reuse 严禁另建新工作树');

    // 验证重挂未执行 add/reset/clean：原树内未提交改动依然完好
    assert.equal(
      fs.readFileSync(path.join(wtDetail.workspace.checkoutRoot, 'src', 'in.ts'), 'utf8'),
      'export const v = 2;\n',
    );
    assert.equal(
      fs.readFileSync(path.join(wtDetail.workspace.checkoutRoot, 'docs', 'out.md'), 'utf8'),
      '# modified out of scope\n',
    );

    const reuseDetail = sidecar.store!.queryRunDetail(reuseRunId)!;
    assert.equal(reuseDetail.binding['deliveredSourceRunId'], wtRunId);
    assert.equal(reuseDetail.binding['deliveredSourceMode'], 'changes');
    assert.equal(reuseDetail.result?.['reviewBasis'], undefined, '只读重挂 Run 严禁冻结他人改动为自身 ReviewBasis');
    assert.equal(fs.existsSync(path.join(layout.runsDir, reuseRunId, 'files.json')), false, '只读重挂 Run 严禁生成 files.json');
    const reuseLog = JSON.parse(fs.readFileSync(logReuse, 'utf8')) as {
      cwd: string;
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    assert.equal(
      reuseLog.cwd.replaceAll('\\', '/').toLowerCase(),
      wtDetail.workspace.checkoutRoot.replaceAll('\\', '/').toLowerCase(),
    );
    const reusePrompt = String(
      ((reuseLog.paramsByMethod['session/prompt']?.[0]?.['prompt'] as Array<Record<string, unknown>>)?.[0]?.['text']) ?? '',
    );
    assert.ok(reusePrompt.includes('src/in.ts'), 'sourceMode=changes 应将上游变更清单注入 prompt');
    assert.ok(reusePrompt.includes('docs/out.md'), 'outOfScope 路径应被披露');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
