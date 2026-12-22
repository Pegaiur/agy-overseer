// Codex GPT 会话与通用契约单测：挂载 runCommonDriverContract，覆盖线程启停/续聊、策略回显、连续性守卫、标题透传与投递前阻断。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { createDefaultDrivers } from '../../../src/adapters/driver-registry.mjs';
import { connectCodexStdio } from '../../../src/platform/codex-stdio.mjs';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { runCommonDriverContract } from '../../support/contracts/driver-common.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createAcpRecorder, createFakeChildProcess } from '../../support/fakes/acp-proc.mjs';
import { DEFAULT_CODEX_POLICY, createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';

function makeCodexSpec(runsDir, projectRoot, runId, extra = {}) {
  return {
    runId,
    runsDir,
    project: { projectId: 'dev', root: projectRoot },
    input: { purpose: 'research', title: 'Codex 契约测试', prompt: 'hi', ...(extra.input || {}) },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'input')),
  };
}

runCommonDriverContract((scenario, h) => {
  if (scenario === 'missing-cli') {
    let connectCalls = 0;
    const codexDrv = createCodexGpt({
      resolveExe: async () => {
        throw Object.assign(new Error('codex missing'), { code: 'CODEX_UNAVAILABLE' });
      },
      connect: () => {
        connectCalls += 1;
        throw new Error('缺失 CLI 不得建立 RPC 连接');
      },
    });
    const rawDriver = createDefaultDrivers({
      codexGpt: codexDrv,
      probeCodex: async () => ({ exe: null, indeterminate: false, timedOut: false, error: null }),
    }).find((d) => d.id === 'codex-gpt');
    return {
      probe: () => rawDriver.probe(),
      start: (ctx) => rawDriver.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-miss'), ctx),
      expectedStartReason: 'codex_unavailable',
      expectedMissingWarnings: ['codex_not_installed'],
      getSpawnCount: () => connectCalls,
    };
  }
  if (scenario === 'capabilities') {
    // 直接读取 createDefaultDrivers 返回的原始驱动声明，绕开 createDriverRegistry 自动补齐
    const codexRaw = createDefaultDrivers().find((d) => d.id === 'codex-gpt');
    return { capabilities: codexRaw?.capabilities };
  }
  if (scenario === 'before-send-order') {
    const drv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'turn/start': (_params, io) => {
          h.markPromptSent();
          queueMicrotask(() => {
            io.emit('turn/completed', {
              turnId: 't-cc-bs',
              turn: { id: 't-cc-bs', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'ok' }] },
            });
          });
          return { turn: { id: 't-cc-bs' } };
        },
      }, { threadId: 'thr-cc-bs', cwd: h.projectRoot }),
    });
    return { start: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-bs'), ctx) };
  }
  if (scenario === 'source-changes-no-leak') {
    let capturedPrompt = '';
    const drv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'turn/start': (params, io) => {
          capturedPrompt = params.input?.[0]?.text || '';
          queueMicrotask(() => {
            io.emit('turn/completed', {
              turnId: 't-cc-src',
              turn: { id: 't-cc-src', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'reviewed' }] },
            });
          });
          return { turn: { id: 't-cc-src' } };
        },
      }, { threadId: 'thr-cc-src', cwd: h.projectRoot }),
    });
    return {
      start: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-src', {
        input: { purpose: 'review', title: '盲审', prompt: '盲审', sourceRunId: h.sourceRun.runId, sourceMode: 'changes' },
        sourceRun: h.sourceRun,
      }), ctx),
      startMissingSource: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-src-miss', {
        input: { purpose: 'review', title: '盲审缺源', prompt: '盲审', sourceRunId: 'missing-id', sourceMode: 'changes' },
        sourceRun: null,
      }), ctx),
      getCapturedPrompt: () => capturedPrompt,
    };
  }
  if (scenario === 'pre-send-failure') {
    const drv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'thread/read': () => { throw new Error('ETIMEDOUT reading thread'); },
        'turn/start': () => { throw new Error('thread/read 失败后严禁发 turn/start'); },
      }, { threadId: 'thr-cc-pre', cwd: h.projectRoot, model: 'gpt-5', reasoningEffort: 'high' }),
    });
    return {
      start: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-pre', {
        executionProfile: { model: 'gpt-5', thoughtLevel: 'high' },
      }), ctx),
    };
  }
  if (scenario === 'unverified-stop') {
    let turnStarted = false;
    const drv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      idleProbeMs: 5_000,
      maxRunMs: 10_000,
      connect: () => createCodexRpcMock({
        'turn/start': () => {
          turnStarted = true;
          return { turn: { id: 't-cc-unver' } };
        },
      }, {
        threadId: 'thr-cc-unver',
        cwd: h.projectRoot,
        close: async () => ({
          ok: false,
          exited: false,
          reason: 'process_exit_unverified',
          message: '终止进程后未获得 exit 证据',
          stopEvidence: { exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' },
        }),
      }),
    });
    return {
      start: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-unver'), ctx),
      triggerStop: async (handle) => {
        await waitFor(() => turnStarted);
        await handle.dispose();
      },
    };
  }
  if (scenario === 'idempotent-dispose') {
    let turnStarted = false;
    let stdinEndCalls = 0;
    let taskkillCalls = 0;
    let closeEvents = 0;
    let childRef = null;
    // 走真实 connectCodexStdio + 假子进程，直接观测生产连接器的真实收尾副作用，杜绝假连接自去重假绿。
    const drv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      idleProbeMs: 5_000,
      maxRunMs: 10_000,
      closeGraceMs: 30,
      killWaitMs: 500,
      connect: (opts) => {
        const conn = connectCodexStdio({
          ...opts,
          platform: 'win32',
          closeGraceMs: 30,
          killWaitMs: 500,
          spawnFn: () => {
            const child = createFakeChildProcess({ pid: 4242, autoCloseOnExit: true });
            const origEnd = child.stdin.end.bind(child.stdin);
            child.stdin.end = (...args) => {
              stdinEndCalls += 1;
              return origEnd(...args);
            };
            let buf = '';
            child.stdin.on('data', (chunk) => {
              buf += chunk.toString('utf8');
              const lines = buf.split('\n');
              buf = lines.pop();
              for (const line of lines) {
                const t = line.trim();
                if (!t) continue;
                const msg = JSON.parse(t);
                if (msg.id === undefined) continue;
                let result = {};
                if (msg.method === 'project/list') result = { data: [] };
                else if (msg.method === 'thread/start') {
                  result = { ...DEFAULT_CODEX_POLICY, thread: { id: 'thr-cc-disp', cwd: h.projectRoot } };
                } else if (msg.method === 'turn/start') {
                  result = { turn: { id: 't-cc-disp' } };
                  child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
                  turnStarted = true;
                  continue;
                }
                child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
              }
            });
            childRef = child;
            return child;
          },
          execFileFn: (cmd, _args, _execOpts, cb) => {
            if (String(cmd).toLowerCase().includes('taskkill')) {
              taskkillCalls += 1;
            }
            childRef.emitExit(1, null);
            cb(null, '', '');
            return {};
          },
        });
        conn.onClose(() => { closeEvents += 1; });
        return conn;
      },
    });
    return {
      start: (ctx) => drv.start(makeCodexSpec(h.runsDir, h.projectRoot, 'c-cc-disp'), ctx),
      waitReady: () => waitFor(() => turnStarted),
      getTeardownCount: () => ({ stdinEndCalls, taskkillCalls, closeEvents }),
    };
  }
  throw new Error(`未知契约场景：${scenario}`);
}, { driverId: 'codex-gpt', name: 'codex-gpt', expectedStopMode: 'external' });

test('自由 Markdown 执行：thread/start 省略策略字段、不调 mcpServerStatus/list、turn/start 省略 outputSchema 并保留完整报告与进度', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-md-');
  const markdownReply = [
    '# 根因分析报告',
    '',
    '在 `src/store/index.mjs` 中发现 **2 处严重阻塞问题**：',
    '',
    '```js',
    'const example = { ok: true };',
    '```',
    '',
    '| 问题 | 严重度 |',
    '|---|---|',
    '| 锁顺序竞争 | P0 |',
  ].join('\n');

  let connRef;
  const mcpCalls = [];
  const adapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connRef = createCodexRpcMock({
        initialize: { serverInfo: { name: 'codex' } },
        'mcpServerStatus/list': (params) => {
          mcpCalls.push(params);
          return { data: [{ name: 'safe-docs', toolCount: 1, toolNames: ['search'] }] };
        },
        'project/list': { data: [{ id: 'proj-dev', name: 'dev', root: 'D:\\repos' }] },
        'thread/start': {
          ...DEFAULT_CODEX_POLICY,
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          thread: { id: 'thread-new-001', cwd: 'D:\\repos\\demo-app', projectRoot: 'D:\\repos' },
        },
        'turn/start': (params, { emit }) => {
          assert.equal('outputSchema' in params, false, 'turn/start 严禁传入 outputSchema');
          assert.deepEqual(Object.keys(params).sort(), ['input', 'threadId']);
          queueMicrotask(() => {
            emit('item/started', { turnId: 'turn-001', item: { id: 'c1', type: 'commandExecution' } });
            emit('item/completed', {
              turnId: 'turn-001',
              item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '正在检查代码文件…' },
            });
            emit('item/completed', {
              turnId: 'turn-001',
              item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: markdownReply },
            });
            emit('turn/completed', { turnId: 'turn-001', turn: { id: 'turn-001', status: 'completed' } });
          });
          return { turn: { id: 'turn-001' } };
        },
      }, { threadId: 'thread-new-001' });
      return connRef;
    },
  });

  const rec = createAcpRecorder();
  const outcome = await adapter.start({
    runId: 'run-gpt-1',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    input: { purpose: 'research', title: '分析并发根因', prompt: '请深入分析并发根因。' },
  }, rec.ctx).done;

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.binding.threadId, 'thread-new-001');
  assert.equal(outcome.binding.model, 'gpt-6.3-astra');
  assert.equal(outcome.binding.reasoningEffort, 'xhigh');
  assert.equal(mcpCalls.length, 0, '不得调用 mcpServerStatus/list');

  const initReq = connRef.sentRequests.find((r) => r.method === 'initialize');
  assert.equal(initReq.params.clientInfo.version, OVERSEER_VERSION);
  const startReq = connRef.sentRequests.find((r) => r.method === 'thread/start');
  assert.equal(startReq.params.projectId, 'proj-dev');
  assert.equal(startReq.params.cwd, 'D:\\repos\\demo-app');
  assert.equal('sandbox' in startReq.params, false, 'thread/start 必须省略 sandbox');
  assert.equal('approvalPolicy' in startReq.params, false, 'thread/start 必须省略 approvalPolicy');
  assert.equal('approvalsReviewer' in startReq.params, false, 'thread/start 必须省略 approvalsReviewer');

  const boundEvent = rec.records.find((e) => e.type === 'bound');
  assert.ok(boundEvent);
  assert.ok(boundEvent.message.includes('gpt-6.3-astra'));
  assert.ok(boundEvent.message.includes('xhigh'));
  assert.ok(!boundEvent.activityText.includes('只读'));

  assert.equal(fs.readFileSync(outcome.result.reportPath, 'utf8'), markdownReply);
  assert.ok(!outcome.result.preview.includes('正在检查代码文件'));
  assert.ok(rec.progresses.length >= 1, '应上报运行中实时进度');
  assert.ok(rec.progresses.every((p) => !String(p.activityText || '').includes('只读')));
});

test('乐观续聊：thread/resume 省略 cwd 与策略字段，目标正忙直接落 blocked / busy', async () => {
  let resumeParams = null;
  const adapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'mcpServerStatus/list': { data: [] },
      'thread/resume': (params) => {
        resumeParams = params;
        const err = new Error('thread already has an active writer');
        err.rpcError = { code: -32000, message: 'thread already has an active writer' };
        throw err;
      },
    }, { useDefaults: false, onUnexpected: (method) => { throw new Error(`busy 时绝不应继续调用 ${method}`); } }),
  });

  const outcome = await adapter.start({
    runId: 'run-gpt-busy',
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '续聊测试', prompt: '继续讨论', threadId: 'thread-busy-123' },
  }, createAcpRecorder().ctx).done;

  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'busy');
  assert.equal(outcome.preStartBlocked, true);
  assert.equal(outcome.binding.threadId, 'thread-busy-123');
  assert.equal('cwd' in resumeParams, false, 'thread/resume 严禁覆盖 cwd');
  assert.equal('sandbox' in resumeParams, false, 'thread/resume 必须省略 sandbox');
  assert.equal('approvalPolicy' in resumeParams, false, 'thread/resume 必须省略 approvalPolicy');
  assert.equal('approvalsReviewer' in resumeParams, false, 'thread/resume 必须省略 approvalsReviewer');
});

test('Desktop 无匹配项目时按授权 cwd 启动，且不调用 mcpServerStatus/list', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-unmatched-');
  const okAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'thread/start': (params) => {
        assert.equal(params.projectId, undefined);
        return { thread: { id: 'thread-unmatched-1', ...DEFAULT_CODEX_POLICY } };
      },
    }, { threadId: 'thread-unmatched-1', turnId: 't-1', completeTurn: true, finalText: '正常完成' }),
  });
  const okOut = await okAdapter.start({
    runId: 'run-unmatched',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'other', root: 'W:\\other-repo' },
    input: { purpose: 'research', title: '无匹配项目测试', prompt: '你好' },
  }, createAcpRecorder().ctx).done;
  assert.equal(okOut.status, 'completed');

  let mcpCalled = false;
  const noMcpAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'mcpServerStatus/list': () => {
        mcpCalled = true;
        return { data: [{ name: 'codex-dispatch', toolCount: 1, toolNames: ['codex_dispatch'] }] };
      },
    }, { threadId: 'thread-no-mcp-gate', turnId: 't-no-mcp', completeTurn: true, finalText: '不再调用隔离门禁' }),
  });
  const noMcpOut = await noMcpAdapter.start({
    runId: 'run-no-mcp',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '无 MCP 门禁测试', prompt: '你好' },
  }, createAcpRecorder().ctx).done;
  assert.equal(mcpCalled, false);
  assert.equal(noMcpOut.status, 'completed');
});

test('续聊返回错误 threadId 拒发并落 thread_mismatch；目录或项目根不同仍可正常发送', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-mismatch-');
  let turnStartCalled = false;
  const mismatchAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/resume': { thread: { id: 'thread-wrong', status: 'idle', cwd: 'D:\\repos\\demo-app' } },
      'turn/start': () => { turnStartCalled = true; throw new Error('线程归属不匹配后不应继续调用 turn/start'); },
    }, { useDefaults: false, onUnexpected: (method) => { throw new Error('线程归属不匹配后不应继续调用 ' + method); } }),
  });
  const out = await mismatchAdapter.start({
    runId: 'run-thread-mismatch',
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    input: { purpose: 'research', title: '线程归属', prompt: '继续', threadId: 'thread-requested' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'thread_mismatch');
  assert.equal(out.binding.threadId, 'thread-requested');
  assert.equal(turnStartCalled, false);

  for (const tc of [
    { id: 't-unrelated-cwd', cwd: 'W:\\unrelated', projectRoot: undefined },
    { id: 't-parent-cwd', cwd: 'D:\\repos', projectRoot: 'D:\\repos' },
    { id: 't-sibling-cwd', cwd: 'W:\\other', projectRoot: 'W:\\other' },
    { id: 't-grouped', cwd: 'D:\\repos\\demo-app\\src', projectRoot: 'D:\\repos' },
  ]) {
    let sent = false;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'thread/resume': {
          ...(tc.projectRoot ? { projectRoot: tc.projectRoot } : {}),
          thread: { id: tc.id, status: 'idle', cwd: tc.cwd },
        },
        'turn/start': (_params, io) => {
          sent = true;
          queueMicrotask(() => {
            io.emit('turn/completed', {
              turnId: 'turn-dir-ok',
              turn: { id: 'turn-dir-ok', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '放行' }] },
            });
          });
          return { turn: { id: 'turn-dir-ok' } };
        },
      }, { threadId: tc.id }),
    });
    const res = await adapter.start({
      runId: `run-${tc.id}`,
      runsDir: path.join(tmpDir, 'runs'),
      project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
      input: { purpose: 'research', title: tc.id, prompt: '继续', threadId: tc.id },
    }, createAcpRecorder().ctx).done;
    assert.equal(res.status, 'completed', tc.id);
    assert.equal(sent, true, tc.id);
  }

  const driveRootAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({}, { threadId: 't-drive', cwd: 'W:\\dev\\repo', turnId: 'turn-d', completeTurn: true, finalText: '盘符根匹配通过' }),
  });
  const driveOut = await driveRootAdapter.start({
    runId: 'run-drive-root',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'drive-w', root: 'W:\\' },
    input: { purpose: 'research', title: '盘符根', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(driveOut.status, 'completed');
});

test('start 同步返回 { done, dispose } 句柄，且不调用 mcpServerStatus/list', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-sync-');
  const mcpCalls = [];
  const adapter = createCodexGpt({
    resolveExe: async () => {
      await Promise.resolve();
      return 'fake-codex.exe';
    },
    connect: () => createCodexRpcMock({
      'mcpServerStatus/list': (params) => {
        mcpCalls.push(params);
        return { data: [] };
      },
    }, { threadId: 'thread-sync-handle', turnId: 't-sync', completeTurn: true, finalText: '完成' }),
  });
  const handle = adapter.start({
    runId: 'run-sync-handle',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '同步句柄', prompt: '测试' },
  }, createAcpRecorder().ctx);
  assert.equal(typeof handle.done?.then, 'function');
  assert.equal(typeof handle.dispose, 'function', 'start 必须同步返回 { done, dispose }');
  const out = await handle.done;
  assert.equal(out.status, 'completed');
  assert.equal(mcpCalls.length, 0);
});

test('策略字段回显仅诚实记录 observed，不触发硬拦截', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-policy-obs-');
  const cases = [
    { label: 'danger-full-access', res: { sandbox: 'danger-full-access', thread: { id: 't1' } }, expectedSandbox: 'danger-full-access' },
    { label: 'read-only', res: { sandbox: 'read-only', thread: { id: 't2' } }, expectedSandbox: 'read-only' },
    { label: 'approvalPolicy=never', res: { thread: { id: 't3', sandbox: 'workspace-write', approvalPolicy: 'never' } }, expectedPolicy: 'never' },
    { label: 'approvalsReviewer=user', res: { thread: { id: 't4', sandbox: 'workspaceWrite', approvalsReviewer: 'user' } }, expectedReviewer: 'user' },
    { label: 'omitted-fields', res: { thread: { id: 't5' } } },
  ];
  for (const tc of cases) {
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({ 'thread/start': tc.res }, { threadId: tc.res.thread.id, turnId: 'turn-ok', completeTurn: true, finalText: '诚实披露完成' }),
    });
    const out = await adapter.start({
      runId: 'run-pol-obs-' + tc.label.replace(/\W+/g, '_'),
      runsDir: path.join(tmpDir, 'runs'),
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', title: tc.label, prompt: '测试' },
    }, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'completed', tc.label);
    if (tc.expectedSandbox) assert.equal(out.binding.observed.sandbox, tc.expectedSandbox);
    if (tc.expectedPolicy) assert.equal(out.binding.observed.approvalPolicy, tc.expectedPolicy);
    if (tc.expectedReviewer) assert.equal(out.binding.observed.approvalsReviewer, tc.expectedReviewer);
  }
});

test('共享线程连续性守卫：expectedLastTurnId 与 expectEmptyThreadHistory 校验', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-continuity-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  await t.test('外部新增轮次时只读 thread/read 捕获并落 blocked / external_thread_activity', async () => {
    let blockedConn = null;
    const adapter = createCodexGpt({
      resolveExe: async () => 'codex.exe',
      connect: () => {
        blockedConn = createCodexRpcMock({
          initialize: {},
          'thread/read': {
            thread: { id: 'thread-shared-1', cwd: 'W:\\dev', status: 'idle', turns: [{ id: 'turn-1', status: 'completed' }, { id: 'turn-ext-99', status: 'completed' }] },
          },
        }, { useDefaults: false, onUnexpected: (method) => { throw new Error('不应执行 ' + method); } });
        return blockedConn;
      },
    });
    const out = await adapter.start({
      runId: 'run-cont-blocked',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', threadId: 'thread-shared-1', title: '共享线程测试', prompt: 'ignored' },
      rawPrompt: 'RAW_SHARED_PROMPT',
      expectedLastTurnId: 'turn-1',
    }, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'blocked');
    assert.equal(out.reason, 'external_thread_activity');
    assert.equal(blockedConn.calls.some((c) => c.method === 'thread/resume'), false);
    assert.equal(blockedConn.calls.some((c) => c.method === 'turn/start'), false);
    assert.equal(blockedConn.calls.some((c) => c.method === 'thread/read' && c.params?.includeTurns === true), true);
  });

  await t.test('最新轮次精确匹配 expectedLastTurnId 时原样透传 rawPrompt', async () => {
    const okPrompts = [];
    const adapter = createCodexGpt({
      resolveExe: async () => 'codex.exe',
      connect: () => createCodexRpcMock({
        'thread/read': { thread: { id: 'thread-shared-1', cwd: 'W:\\dev', status: 'idle', turns: [{ id: 'turn-1', status: 'completed' }] } },
        'thread/resume': { ...DEFAULT_CODEX_POLICY, thread: { id: 'thread-shared-1', cwd: 'W:\\dev', ...DEFAULT_CODEX_POLICY } },
        'turn/start': (params, { emit }) => {
          okPrompts.push(params.input[0].text);
          queueMicrotask(() => {
            emit('turn/completed', {
              turnId: 'turn-2',
              turn: { id: 'turn-2', status: 'completed', items: [{ id: 'm2', type: 'agentMessage', phase: 'final_answer', text: '续轮正常完成' }] },
            });
          });
          return { turn: { id: 'turn-2' } };
        },
      }, { threadId: 'thread-shared-1' }),
    });
    const out = await adapter.start({
      runId: 'run-cont-ok',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', threadId: 'thread-shared-1', title: '共享线程测试', prompt: 'ignored' },
      rawPrompt: 'RAW_SHARED_PROMPT_VERBATIM',
      expectedLastTurnId: 'turn-1',
    }, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'completed');
    assert.equal(out.binding.turnId, 'turn-2');
    assert.deepEqual(okPrompts, ['RAW_SHARED_PROMPT_VERBATIM']);
  });

  await t.test('expectEmptyThreadHistory：存在历史轮次或缺失 turns 字段阻断，显式 [] 放行', async () => {
    for (const tc of [
      { id: 'thr-empty-hist', thread: { id: 'thr-empty-hist', cwd: 'W:\\dev', status: 'idle', turns: [{ id: 'turn-human-first', status: 'completed' }] }, expectStatus: 'blocked' },
      { id: 'thr-empty-miss', thread: { id: 'thr-empty-miss', cwd: 'W:\\dev', status: 'idle' }, expectStatus: 'blocked' },
    ]) {
      let seenConn = null;
      const adapter = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () => {
          seenConn = createCodexRpcMock({
            initialize: {},
            'thread/read': { thread: tc.thread },
          }, { useDefaults: false, onUnexpected: (method) => { throw new Error('不应继续调用 ' + method); } });
          return seenConn;
        },
      });
      const out = await adapter.start({
        runId: `run-${tc.id}`,
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', threadId: tc.id, title: '空线程核验', prompt: 'ignored' },
        rawPrompt: 'RAW_EMPTY_THREAD_PROMPT',
        expectEmptyThreadHistory: true,
      }, createAcpRecorder().ctx).done;
      assert.equal(out.status, tc.expectStatus, tc.id);
      assert.equal(out.reason, 'external_thread_activity', tc.id);
      assert.equal(seenConn.calls.some((c) => c.method === 'thread/read' && c.params?.includeTurns === true), true);
      assert.equal(seenConn.calls.some((c) => c.method === 'turn/start'), false);
    }

    const okAdapter = createCodexGpt({
      resolveExe: async () => 'codex.exe',
      connect: () => createCodexRpcMock({
        'thread/read': { thread: { id: 'thr-empty-ok', cwd: 'W:\\dev', status: 'idle', turns: [] } },
        'thread/resume': { ...DEFAULT_CODEX_POLICY, thread: { id: 'thr-empty-ok', cwd: 'W:\\dev', ...DEFAULT_CODEX_POLICY } },
      }, { threadId: 'thr-empty-ok', turnId: 'turn-first-ok', completeTurn: true, finalText: '首轮成功' }),
    });
    const okOut = await okAdapter.start({
      runId: 'run-thr-empty-ok',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', threadId: 'thr-empty-ok', title: '空线程放行', prompt: 'ignored' },
      rawPrompt: 'RAW_EMPTY_THREAD_PROMPT',
      expectEmptyThreadHistory: true,
    }, createAcpRecorder().ctx).done;
    assert.equal(okOut.status, 'completed');
    assert.equal(okOut.binding.turnId, 'turn-first-ok');
  });
});

test('显式目标投递前 thread/read 报错阻断且绝不发 turn/start', async (t) => {
  let turnStartCalled = false;
  let threadStartModel = null;
  const gpt = createCodexGpt({
    resolveExe: async () => 'C:\\fake\\codex.exe',
    connect: async () => createCodexRpcMock({
      'thread/start': (params) => {
        threadStartModel = params?.model ?? null;
        return { thread: { id: 'thr-pre-err' }, model: 'gpt-5', reasoningEffort: 'high' };
      },
      'thread/read': () => { throw new Error('ETIMEDOUT reading thread'); },
      'turn/start': () => {
        turnStartCalled = true;
        return { turn: { id: 'turn-should-not-run' } };
      },
    }, { threadId: 'thr-pre-err' }),
  });
  const tmpDir = withTempDir(t, 'ovsr-codex-preerr-');
  const out = await gpt.start({
    runId: 'run-pre-err',
    project: { id: 'p', root: tmpDir },
    runsDir: tmpDir,
    purpose: 'research',
    executionProfile: { model: 'gpt-5', thoughtLevel: 'high' },
    input: { prompt: 'hello', title: 'pre-send error' },
  }, createAcpRecorder().ctx).done;
  assert.equal(threadStartModel, 'gpt-5', '必须走显式目标分支');
  assert.equal(turnStartCalled, false, 'thread/read 报错时严禁直接调用 turn/start');
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'pre_send_check_failed');
});

test('未投递前 CODEX_UNAVAILABLE 与续聊相对目录 cwd="." 行为', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-misc-');
  const missingAdapter = createCodexGpt({
    resolveExe: async () => {
      throw Object.assign(new Error('codex missing'), { code: 'CODEX_UNAVAILABLE' });
    },
  });
  const missingOut = await missingAdapter.start({
    runId: 'run-missing-exe',
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'review', title: '运行中卸载', prompt: 'hi' },
  }, createAcpRecorder().ctx).done;
  assert.equal(missingOut.status, 'failed');
  assert.equal(missingOut.reason, 'codex_unavailable');

  let settingsCalled = false;
  const relAdapter = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/resume': { cwd: '.', thread: { id: 'thr-rel' } },
      'thread/settings/update': () => { settingsCalled = true; return {}; },
      'thread/read': { thread: { id: 'thr-rel', status: 'idle', model: 'gpt-5.4' } },
      'turn/start': (_params, { emit }) => {
        setTimeout(() => {
          emit('turn/completed', { turnId: 't-rel', turn: { id: 't-rel', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'ok' }] } });
        }, 5);
        return { turn: { id: 't-rel' } };
      },
    }, { useDefaults: false }),
  });
  const relOut = await relAdapter.start({
    runId: 'run-rel-cwd',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: null },
    input: { purpose: 'review', threadId: 'thr-rel', title: '相对目录续聊', prompt: 'hi' },
  }, createAcpRecorder().ctx).done;
  assert.equal(relOut.status, 'completed');
  assert.equal(settingsCalled, true);
});

test('thread/name/set 标题透传：非空无告警、缺省或空白记 thread_title_missing、RPC 失败记 thread_name_set_failed', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-title-');
  const runsDir = path.join(tmpDir, 'runs');

  let seenNameParams = null;
  const okAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ 'thread/name/set': (params) => { seenNameParams = params; return {}; } }, { threadId: 'thr-title-ok', turnId: 'trn-1', completeTurn: true, finalText: 'done' }),
  });
  const okOut = await okAdapter.start({
    runId: 'run-title-ok',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '  修复标题透传 · 架构专家  ', prompt: 'hi' },
  }, createAcpRecorder().ctx).done;
  assert.equal(okOut.status, 'completed');
  assert.deepEqual(seenNameParams, { threadId: 'thr-title-ok', name: '修复标题透传 · 架构专家' });
  assert.equal(okOut.result.warnings, undefined);

  let nameSetCalled = false;
  const missAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ 'thread/name/set': () => { nameSetCalled = true; return {}; } }, { threadId: 'thr-title-miss', turnId: 'trn-2', completeTurn: true, finalText: 'done' }),
  });
  const missRec = createAcpRecorder();
  const missOut = await missAdapter.start({
    runId: 'run-title-miss',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '   ', prompt: 'hi' },
  }, missRec.ctx).done;
  assert.equal(missOut.status, 'completed');
  assert.equal(nameSetCalled, false);
  assert.deepEqual(missOut.result.warnings, ['thread_title_missing']);
  assert.ok(missRec.progresses.some((p) => p.kind === 'notice' && String(p.message).includes('thread_title_missing')));

  const failAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ 'thread/name/set': new Error('rpc_denied') }, { threadId: 'thr-title-fail', turnId: 'trn-3', completeTurn: true, finalText: 'done' }),
  });
  const failRec = createAcpRecorder();
  const failOut = await failAdapter.start({
    runId: 'run-title-fail',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '有效标题', prompt: 'hi' },
  }, failRec.ctx).done;
  assert.equal(failOut.status, 'completed');
  assert.deepEqual(failOut.result.warnings, ['thread_name_set_failed']);
  assert.ok(failRec.progresses.some((p) => p.kind === 'notice' && String(p.message).includes('thread/name/set')));
});

test('thread/resume 非忙碌失败标记 preStartBlocked:true 以便结算退还预算', async () => {
  const adapter = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/resume': () => { throw new Error('thread not found'); },
    }, { useDefaults: false, onUnexpected: (method) => { throw new Error('resume 失败后严禁继续调用 ' + method); } }),
  });
  const out = await adapter.start({
    runId: 'run-resume-fail-refund',
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', threadId: 'thr-missing-1', title: '恢复失败退费', prompt: 'hi' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'failed');
  assert.equal(out.reason, 'resume_failed');
  assert.equal(out.preStartBlocked, true);
});
