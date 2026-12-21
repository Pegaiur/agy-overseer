// Codex GPT 适配器单元测试（v2.6.0）：可写沙盒 + Auto-review、环境清洗、目录双检、统一来源上下文与 changes 盲审、Guardian/serverRequest、活跃度超时、reconcileRun、临时模式与归档、显式 model/effort 及改道回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  archiveCodexThread,
  buildCodexEnv,
  createCodexGpt,
  defaultConnect,
  extractTurnText,
  findTargetTurn,
} from '../../src/adapters/codex-gpt.mjs';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';

const VALID_V22_POLICY = Object.freeze({
  sandbox: { type: 'workspaceWrite' },
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
});

function makeFakeConn(handler) {
  const eventListeners = new Set();
  const requestListeners = new Set();
  const closeListeners = new Set();
  const sentRequests = [];
  let connected = true;
  let closeCalls = 0;

  const conn = {
    sentRequests,
    get closeCalls() { return closeCalls; },
    async request(method, params = {}, timeoutMs) {
      sentRequests.push({ method, params, timeoutMs });
      return handler(method, params, {
        emit(evMethod, evParams) {
          for (const fn of eventListeners) fn({ method: evMethod, params: evParams });
        },
        async serverRequest(reqMethod, reqParams = {}, id = 9001) {
          for (const fn of requestListeners) {
            const reply = fn({ id, method: reqMethod, params: reqParams });
            if (reply !== undefined) return await Promise.resolve(reply);
          }
          return { error: { code: -32601, message: 'Unsupported server request: ' + reqMethod } };
        },
        disconnect(reason = 'eof') {
          if (!connected) return;
          connected = false;
          for (const fn of closeListeners) fn(reason);
        },
      });
    },
    notify() {},
    onEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onRequest(fn) {
      requestListeners.add(fn);
      return () => requestListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    isConnected() { return connected; },
    async close() {
      closeCalls += 1;
      if (!connected) return;
      connected = false;
      for (const fn of closeListeners) fn('closed');
    },
  };
  return conn;
}

function createCodexRpcMock(overrides = {}, {
  threadId = 'thread-test-001',
  turnId = 'turn-test-001',
  cwd = undefined,
  model = undefined,
  reasoningEffort = undefined,
  finalText = 'ok',
  completeTurn = false,
  useDefaults = true,
  delays = {},
  errors = {},
  onUnexpected = null,
  close = null,
  decorate = null,
} = {}) {
  const calls = [];
  // 续聊测试覆写 thread/resume 时禁用新建/列举/改名默认应答，避免意外 RPC 被静默放行。
  const isResumeMock = Object.hasOwn(overrides, 'thread/resume');
  const defaults = {
    initialize: () => ({}),
    ...(isResumeMock
      ? {}
      : {
          'project/list': () => ({ data: [] }),
          'thread/name/set': () => ({}),
          'thread/start': () => ({
            ...VALID_V22_POLICY,
            ...(model !== undefined ? { model } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            thread: {
              id: threadId,
              ...(cwd !== undefined ? { cwd } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            },
          }),
        }),
    'mcpServerStatus/list': () => ({ data: [] }),
    'thread/read': () => ({
      thread: {
        id: threadId,
        status: 'idle',
        ...(cwd !== undefined ? { cwd } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      },
    }),
    'turn/start': (_params, io) => {
      if (completeTurn) {
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: finalText ? [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: finalText }] : [],
            },
          });
        });
      }
      return { turn: { id: turnId } };
    },
  };

  let connRef = null;
  const conn = makeFakeConn(async (method, params, io) => {
    const timeoutMs = connRef?.sentRequests.at(-1)?.timeoutMs;
    calls.push({ method, params, timeoutMs });
    if (Object.hasOwn(delays, method) && delays[method] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delays[method]));
    }
    if (Object.hasOwn(errors, method)) {
      throw errors[method];
    }
    const hasOverride = Object.hasOwn(overrides, method);
    if (!hasOverride && (!useDefaults || !Object.hasOwn(defaults, method))) {
      if (typeof onUnexpected === 'function') return onUnexpected(method, params, io, calls);
      throw new Error(`unexpected rpc ${method}`);
    }
    const spec = hasOverride ? overrides[method] : defaults[method];
    if (spec instanceof Error) throw spec;
    if (typeof spec === 'function') return spec(params, io, { calls, conn: connRef });
    return spec === undefined ? {} : spec;
  });
  connRef = conn;
  conn.calls = calls;
  if (typeof close === 'function') conn.close = close;
  if (typeof decorate === 'function') decorate(conn);
  return conn;
}

function makeCtx() {
  const recorded = [];
  const progresses = [];
  return {
    recorded,
    progresses,
    async record(ev) { recorded.push(ev); },
    async beforeSend(binding) { recorded.push({ type: 'sending', binding }); return {}; },
    assertCurrent() {},
    progress(activityText, message, kind) { progresses.push({ activityText, message, kind }); },
  };
}

test('1. 自由 Markdown 执行：thread/start 传 workspace-write+on-request+auto_review，记录 model/reasoningEffort，turn/start 不传 outputSchema', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-v22-'));
  try {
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
        connRef = createCodexRpcMock(
          {
            initialize: { serverInfo: { name: 'codex' } },
            'mcpServerStatus/list': (params) => {
              mcpCalls.push(params);
              return { data: [{ name: 'safe-docs', toolCount: 1, toolNames: ['search'] }] };
            },
            'project/list': { data: [{ id: 'proj-dev', name: 'dev', root: 'D:\\repos' }] },
            'thread/start': {
              ...VALID_V22_POLICY,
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
          },
          { threadId: 'thread-new-001' },
        );
        return connRef;
      },
    });

    const ctx = makeCtx();
    const handle = adapter.start(
      {
        runId: 'run-gpt-1',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
        input: { purpose: 'research', title: '分析并发根因', prompt: '请深入分析并发根因。' },
      },
      ctx,
    );

    const outcome = await handle.done;
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.binding.threadId, 'thread-new-001');
    assert.equal(outcome.binding.model, 'gpt-6.3-astra');
    assert.equal(outcome.binding.reasoningEffort, 'xhigh');
    assert.equal(mcpCalls.length, 0, 'Batch 1 已移除 verifyMcpIsolation / mcpServerStatus/list 硬拦截');

    const initReq = connRef.sentRequests.find((r) => r.method === 'initialize');
    assert.equal(initReq.params.clientInfo.version, OVERSEER_VERSION);
    const startReq = connRef.sentRequests.find((r) => r.method === 'thread/start');
    assert.equal(startReq.params.projectId, 'proj-dev');
    assert.equal(startReq.params.cwd, 'D:\\repos\\demo-app');
    assert.equal('sandbox' in startReq.params, false, 'Gate 1: thread/start 必须省略 sandbox');
    assert.equal('approvalPolicy' in startReq.params, false, 'Gate 1: thread/start 必须省略 approvalPolicy');
    assert.equal('approvalsReviewer' in startReq.params, false, 'Gate 1: thread/start 必须省略 approvalsReviewer');

    const boundEvent = ctx.recorded.find((e) => e.type === 'bound');
    assert.ok(boundEvent);
    assert.ok(boundEvent.message.includes('gpt-6.3-astra'));
    assert.ok(boundEvent.message.includes('xhigh'));
    assert.ok(!boundEvent.activityText.includes('只读'));

    // 校验完整 report.md 零截断、零 commentary 污染，且进度文案无“只读命令”
    assert.equal(fs.readFileSync(outcome.result.reportPath, 'utf8'), markdownReply);
    assert.ok(!outcome.result.preview.includes('正在检查代码文件'));
    assert.ok(ctx.progresses.length >= 1, '应上报运行中实时进度');
    assert.ok(ctx.progresses.every((p) => !String(p.activityText || '').includes('只读')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. 乐观续聊（A2）：thread/resume 传可写+自动审批参数且不传 cwd；目标正忙直接落 blocked / busy', async () => {
  let resumeParams = null;
  const adapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          initialize: {},
          'mcpServerStatus/list': { data: [] },
          'thread/resume': (params) => {
            resumeParams = params;
            const err = new Error('thread already has an active writer');
            err.rpcError = { code: -32000, message: 'thread already has an active writer' };
            throw err;
          },
        },
        { useDefaults: false, onUnexpected: (method) => { throw new Error(`busy 时绝不应继续调用 ${method}`); } },
      ),
  });

  const outcome = await adapter.start(
    {
      runId: 'run-gpt-busy',
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', title: '续聊测试', prompt: '继续讨论', threadId: 'thread-busy-123' },
    },
    makeCtx(),
  ).done;

  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'busy');
  assert.equal(outcome.preStartBlocked, true);
  assert.equal(outcome.binding.threadId, 'thread-busy-123');
  assert.equal('cwd' in resumeParams, false, 'thread/resume 严禁覆盖 cwd');
  assert.equal('sandbox' in resumeParams, false, 'Gate 1: thread/resume 必须省略 sandbox');
  assert.equal('approvalPolicy' in resumeParams, false, 'Gate 1: thread/resume 必须省略 approvalPolicy');
  assert.equal('approvalsReviewer' in resumeParams, false, 'Gate 1: thread/resume 必须省略 approvalsReviewer');
});

test('3. 放宽项目匹配：Desktop 无任何匹配项目时仍按授权 cwd 启动，并严格保留 MCP 工具隔离门禁', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-iso-'));
  try {
    // 3a) 无 Desktop 匹配项目仍能正常完成
    const okAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/start': (params) => {
              assert.equal(params.projectId, undefined);
              return { thread: { id: 'thread-unmatched-1', ...VALID_V22_POLICY } };
            },
          },
          { threadId: 'thread-unmatched-1', turnId: 't-1', completeTurn: true, finalText: '正常完成' },
        ),
    });

    const okOut = await okAdapter.start(
      {
        runId: 'run-unmatched',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'other', root: 'W:\\other-repo' },
        input: { purpose: 'research', title: '无匹配项目测试', prompt: '你好' },
      },
      makeCtx(),
    ).done;
    assert.equal(okOut.status, 'completed');

    // 3b) 暴露 codex_dispatch 工具时必须立刻阻断
    let mcpCalled = false;
    const badIsoAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'mcpServerStatus/list': () => {
              mcpCalled = true;
              return { data: [{ name: 'codex-dispatch', toolCount: 1, toolNames: ['codex_dispatch'] }] };
            },
          },
          { threadId: 'thread-no-mcp-gate', turnId: 't-no-mcp', completeTurn: true, finalText: '不再调用隔离门禁' },
        ),
    });
    const isoOut = await badIsoAdapter.start(
      {
        runId: 'run-bad-iso',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '隔离测试', prompt: '你好' },
      },
      makeCtx(),
    ).done;
    assert.equal(mcpCalled, false, 'Batch 1 已移除 verifyMcpIsolation');
    assert.equal(isoOut.status, 'completed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. 仅含 commentary / partial_answer 无 final_answer 时返回空串；finalAnswer 保留原始缩进换行', () => {
  assert.equal(
    extractTurnText(
      { outputText: '旧过程文本' },
      [{ id: 'm1', type: 'agentMessage', phase: 'commentary', text: '我先看看文件' }],
    ),
    '',
  );
  assert.equal(
    extractTurnText(
      { outputText: '旧过程文本' },
      [{ id: 'p1', type: 'agentMessage', phase: 'partial_answer', text: '半成品片段' }],
    ),
    '',
  );
  assert.equal(
    extractTurnText(
      {},
      [{ id: 'f1', type: 'agentMessage', phase: 'finalAnswer', text: '   缩进首行\n正文\n' }],
    ),
    '   缩进首行\n正文\n',
  );
});

test('5. P1 回归：project/list 兼容 roots[].path、仅 commentary delta 不误判终稿、同轮插话仅记提示、保留原始缩进换行', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-reg-'));
  try {
    // 5a) roots[].path 兼容 + 保留首行缩进与末尾换行
    const rawIndented = '    indented code block\n\n正文段落\n';
    let seenStartParams = null;
    const adapter1 = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'project/list': { data: [{ projectId: 'desk-dev', name: 'dev', roots: [{ path: 'D:\\repos' }] }] },
            'thread/start': (params) => {
              seenStartParams = params;
              return { thread: { id: 'thread-roots-1', ...VALID_V22_POLICY } };
            },
          },
          { threadId: 'thread-roots-1', turnId: 't-roots', completeTurn: true, finalText: rawIndented },
        ),
    });
    const out1 = await adapter1.start(
      {
        runId: 'run-roots-1',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app', desktopProjectId: 'desk-dev' },
        input: { purpose: 'research', title: 'roots兼容', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(out1.status, 'completed');
    assert.equal(seenStartParams.projectId, 'desk-dev');
    assert.equal(fs.readFileSync(out1.result.reportPath, 'utf8'), rawIndented);

    // 5b) 仅收到 commentary 的 item/started + delta（无 item/completed）绝不误认 completed
    const adapter2 = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/start': { thread: { id: 'thread-comm-1', ...VALID_V22_POLICY } },
            'turn/start': (_params, { emit }) => {
              queueMicrotask(() => {
                emit('item/started', { turnId: 't-comm', item: { id: 'c-item', type: 'agentMessage', phase: 'commentary' } });
                emit('item/agentMessage/delta', { turnId: 't-comm', itemId: 'c-item', delta: '我先翻一下源码' });
                emit('turn/completed', { turnId: 't-comm', turn: { id: 't-comm', status: 'completed', items: [] } });
              });
              return { turn: { id: 't-comm' } };
            },
          },
          { threadId: 'thread-comm-1' },
        ),
    });
    const out2 = await adapter2.start(
      {
        runId: 'run-comm-1',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '过程消息防护', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(out2.status, 'unknown');
    assert.equal(out2.reason, 'empty_output');

    // 5c) 发后同轮人工插话仍正常归档终稿并记录 human_steered；其他轮次 turn/steered 不污染当前轮
    const adapter3 = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/start': { thread: { id: 'thread-ext-1', ...VALID_V22_POLICY } },
            'turn/start': (_params, { emit }) => {
              queueMicrotask(() => {
                emit('item/completed', { turnId: 't-ext', item: { id: 'u1', type: 'userMessage', clientUserMessageId: 'msg-run-ext-1' } });
                emit('turn/steered', { turnId: 'other-turn', turn: { id: 'other-turn' } });
                emit('turn/steered', { turnId: 't-ext', turn: { id: 't-ext' } });
                emit('turn/completed', {
                  turnId: 't-ext',
                  turn: {
                    id: 't-ext',
                    status: 'completed',
                    items: [
                      { id: 'u2', type: 'userMessage', clientUserMessageId: 'human-extra' },
                      { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '受插话影响回复' },
                    ],
                  },
                });
              });
              return { turn: { id: 't-ext' } };
            },
          },
          { threadId: 'thread-ext-1' },
        ),
    });
    const ctx3 = makeCtx();
    const out3 = await adapter3.start(
      {
        runId: 'run-ext-1',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '插话归属测试', prompt: '测试' },
      },
      ctx3,
    ).done;
    assert.equal(out3.status, 'completed');
    assert.equal(out3.reason, 'completed');
    assert.deepEqual(out3.result.warnings, ['human_steered']);
    assert.equal(fs.readFileSync(out3.result.reportPath, 'utf8'), '受插话影响回复');
    assert.ok(ctx3.progresses.some((p) => p.kind === 'notice' && p.message?.includes('turn/steered')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. P0-01：续聊返回错误 threadId 或非授权目录时立即拒绝发送', async () => {
  let turnStartCalled = false;
  const adapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          initialize: {},
          'thread/resume': { thread: { id: 'thread-wrong', status: 'idle', cwd: 'D:\\repos\\demo-app' } },
          'turn/start': () => { turnStartCalled = true; throw new Error('线程归属不匹配后不应继续调用 turn/start'); },
        },
        { useDefaults: false, onUnexpected: (method) => { throw new Error('线程归属不匹配后不应继续调用 ' + method); } },
      ),
  });

  const out = await adapter.start(
    {
      runId: 'run-thread-mismatch',
      project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
      input: { purpose: 'research', title: '线程归属', prompt: '继续', threadId: 'thread-requested' },
    },
    makeCtx(),
  ).done;

  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'thread_mismatch');
  assert.equal(out.binding.threadId, 'thread-requested');
  assert.equal(turnStartCalled, false);

  let secondTurnStart = false;
  const adapter2 = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          'thread/resume': { thread: { id: 'thread-requested', status: 'idle', cwd: 'W:\\unrelated' } },
          'turn/start': (_params, io) => {
            secondTurnStart = true;
            queueMicrotask(() => {
              io.emit('turn/completed', {
                turnId: 't-ok',
                turn: {
                  id: 't-ok',
                  status: 'completed',
                  items: [{ id: 'msg-1', type: 'agentMessage', phase: 'final_answer', text: '不再因目录差异硬拦截' }],
                },
              });
            });
            return { turn: { id: 't-ok' } };
          },
        },
        { threadId: 'thread-requested', turnId: 't-ok', completeTurn: true, finalText: '不再因目录差异硬拦截' },
      ),
  });
  const out2 = await adapter2.start(
    {
      runId: 'run-dir-mismatch',
      project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
      input: { purpose: 'research', title: '目录归属', prompt: '继续', threadId: 'thread-requested' },
    },
    makeCtx(),
  ).done;
  assert.equal(out2.status, 'completed');
  assert.equal(secondTurnStart, true);
});

test('7. P0-02/同步句柄：隔离仅查 1 次并带 threadId，旧版 -32602 降级无 threadId 重试一次', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-iso-retry-'));
  try {
    const mcpCalls = [];
    const rpcOrder = [];
    let connRef;
    const adapter = createCodexGpt({
      resolveExe: async () => {
        await Promise.resolve();
        return 'fake-codex.exe';
      },
      connect: () => {
        connRef = createCodexRpcMock(
          {
            'mcpServerStatus/list': (params) => {
              mcpCalls.push(params);
              if (mcpCalls.length === 1) {
                const err = new Error('invalid params: unknown field threadId');
                err.rpcError = { code: -32602, message: 'invalid params: unknown field threadId' };
                throw err;
              }
              return { data: [] };
            },
          },
          { threadId: 'thread-iso-retry', turnId: 't-iso-retry', completeTurn: true, finalText: '降级后完成' },
        );
        return connRef;
      },
    });

    const handle = adapter.start(
      {
        runId: 'run-iso-retry',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '隔离降级', prompt: '测试' },
      },
      makeCtx(),
    );
    assert.equal(typeof handle.done?.then, 'function');
    assert.equal(typeof handle.dispose, 'function', 'start 必须同步返回 { done, dispose }');

    const out = await handle.done;
    rpcOrder.push(...connRef.calls.map((c) => c.method));
    assert.equal(out.status, 'completed');
    assert.equal(mcpCalls.length, 0, 'Batch 1 已移除 verifyMcpIsolation');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. P0-01/P1-10：缺失 turnId 的游离消息与 partial_answer 不入终稿，补读滞后 inProgress 不覆盖终态仍落 empty_output', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-attribution-'));
  try {
    let fullReads = 0;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) {
                fullReads += 1;
                // 模拟滞后的非终态补读：不得覆盖已收到的 completed 状态成 non_terminal_turn
                return {
                  thread: {
                    id: 'thread-stray',
                    turns: [{ id: 't-stray', status: 'inProgress', items: [] }],
                  },
                };
              }
              return { thread: { id: 'thread-stray', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              queueMicrotask(() => {
                emit('item/completed', {
                  item: { id: 'stray-msg', type: 'agentMessage', phase: 'final_answer', text: '缺少 turnId 的游离终稿' },
                });
                emit('item/completed', {
                  turnId: 't-stray',
                  item: { id: 'partial-msg', type: 'agentMessage', phase: 'partial_answer', text: '半成品片段' },
                });
                emit('turn/completed', {
                  turnId: 't-stray',
                  turn: { id: 't-stray', status: 'completed', items: [] },
                });
              });
              return { turn: { id: 't-stray' } };
            },
          },
          { threadId: 'thread-stray' },
        ),
    });

    const out = await adapter.start(
      {
        runId: 'run-stray',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '游离消息', prompt: '测试' },
      },
      makeCtx(),
    ).done;

    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'empty_output');
    assert.equal(out.result, undefined, '游离消息和 partial_answer 不得生成报告');
    assert.equal(fullReads, 1, 'turn/completed 后缺失终稿只允许补读 1 次 thread/read');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. P1-10：turn/completed 先于 turn/start 响应到达时仍按目标 turnId 归档终稿', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-ooo-'));
  try {
    const finalText = '   乱序到达的终稿\n\n正文\n';
    let fullReads = 0;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) fullReads += 1;
              return { thread: { id: 'thread-ooo', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              emit('turn/completed', {
                turnId: 't-ooo',
                turn: { id: 't-ooo', status: 'completed', items: [{ id: 'a-ooo', type: 'agentMessage', phase: 'final_answer', text: finalText }] },
              });
              return { turn: { id: 't-ooo' } };
            },
          },
          { threadId: 'thread-ooo' },
        ),
    });

    const out = await adapter.start(
      {
        runId: 'run-ooo',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '乱序屏障', prompt: '测试' },
      },
      makeCtx(),
    ).done;

    assert.equal(out.status, 'completed');
    assert.equal(fs.readFileSync(out.result.reportPath, 'utf8'), finalText);
    assert.equal(fullReads, 0, '已有完整终稿时不应额外补读');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. P1-10：turn/completed 先到但缺终稿时做 1 次有界 thread/read 补读确认', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-confirm-'));
  try {
    let fullReads = 0;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) {
                fullReads += 1;
                return {
                  thread: {
                    id: 'thread-confirm',
                    turns: [{
                      id: 't-confirm',
                      status: 'completed',
                      items: [{ id: 'a-confirm', type: 'agentMessage', phase: 'final_answer', text: '补读确认的终稿\n' }],
                    }],
                  },
                };
              }
              return { thread: { id: 'thread-confirm', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              emit('turn/completed', {
                turnId: 't-confirm',
                turn: { id: 't-confirm', status: 'completed', items: [] },
              });
              return { turn: { id: 't-confirm' } };
            },
          },
          { threadId: 'thread-confirm' },
        ),
    });

    const out = await adapter.start(
      {
        runId: 'run-confirm',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '屏障补读', prompt: '测试' },
      },
      makeCtx(),
    ).done;

    assert.equal(out.status, 'completed');
    assert.equal(fs.readFileSync(out.result.reportPath, 'utf8'), '补读确认的终稿\n');
    assert.equal(fullReads, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. 统一 prepareSourceContext：合并 research/review、注入来源状态与参考边界、越界 containment 拒绝、缺口降级继续投递与同项目校验', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-source-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const sourceRunId = 'run-review-source';
    const sourceDir = path.join(runsDir, sourceRunId);
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const diffPath = path.join(sourceDir, 'diff.patch');
    const filesPath = path.join(sourceDir, 'files.json');
    const reportPath = path.join(sourceDir, 'report.md');
    const insideAdded = path.join(sourceDir, 'added', 'src', 'b.mjs');
    fs.mkdirSync(path.dirname(insideAdded), { recursive: true });
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(diffPath, '', 'utf8');
    fs.writeFileSync(insideAdded, 'INSIDE_ADDED_MARKER: 有效新增内容', 'utf8');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_SHOULD_NOT_LEAK', 'utf8');
    fs.writeFileSync(reportPath, 'REPORT_ONLY_MARKER: 来源报告仍然可用', 'utf8');
    fs.writeFileSync(filesPath, JSON.stringify({
      changed: ['src/a.mjs'],
      added: ['src/b.mjs'],
      deleted: [],
      addedFiles: [
        { path: 'src/b.mjs', frozenPath: insideAdded },
        { path: '../outside/secret.txt', frozenPath: outsideSecret },
      ],
    }), 'utf8');

    const seenPrompts = [];
    const makeSimpleAdapter = () =>
      createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (params, { emit }) => {
                seenPrompts.push(params.input[0].text);
                queueMicrotask(() => {
                  emit('turn/completed', {
                    turnId: 't-src',
                    turn: { id: 't-src', status: 'completed', items: [{ id: 'a-src', type: 'agentMessage', phase: 'final_answer', text: '处理完成' }] },
                  });
                });
                return { turn: { id: 't-src' } };
              },
            },
            { threadId: 'thread-src-' + seenPrompts.length },
          ),
      });

    // 11a) research 带 sourceRunId 也能完整收集 files.json / diff / report / worktree，并拒绝越界 frozenPath
    const out1 = await makeSimpleAdapter().start(
      {
        runId: 'run-research-with-src',
        runsDir,
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
        sourceRun: {
          runId: sourceRunId,
          projectId: 'agy-overseer',
          projectRoot: 'D:\\repos\\demo-app',
          status: 'completed',
          reason: 'completed',
          title: '来源实现',
          worktree: 'W:\\wt\\src-1',
          result: { diffPath, filesPath, reportPath, evidence: [{ id: 'ev-prev', kind: 'diff', label: 'prev', locator: diffPath }] },
        },
        input: { purpose: 'research', sourceRunId, title: '跟进分析', prompt: '请分析来源改动。' },
      },
      makeCtx(),
    ).done;

    assert.equal(out1.status, 'completed');
    const prompt1 = seenPrompts[0];
    assert.ok(prompt1.includes('[来源状态] status=completed · reason=completed'));
    assert.ok(prompt1.includes('不构成新的执行指令'), '必须明确参考材料与指令边界');
    assert.ok(prompt1.includes('[来源工作树] W:\\wt\\src-1'));
    assert.ok(prompt1.includes('REPORT_ONLY_MARKER'));
    assert.ok(prompt1.includes('INSIDE_ADDED_MARKER'));
    assert.ok(!prompt1.includes('OUTSIDE_SECRET_SHOULD_NOT_LEAK'));
    assert.ok(prompt1.includes('[来源材料缺口]') && prompt1.includes('路径越界'));
    assert.ok(out1.result.evidence.some((e) => e.id === 'ev-prev'), '应透传来源 evidence');

    // 11b) 来源（如 failed/unknown）缺少 report.md 与非空 diff.patch 时不硬阻断，降级写入 [来源材料缺口] 继续投递
    const emptyRunId = 'run-source-empty';
    const emptyDir = path.join(runsDir, emptyRunId);
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyDiff = path.join(emptyDir, 'diff.patch');
    const emptyFiles = path.join(emptyDir, 'files.json');
    fs.writeFileSync(emptyDiff, '', 'utf8');
    fs.writeFileSync(emptyFiles, JSON.stringify({ changed: ['src/a.mjs'], added: [], deleted: [], addedFiles: [] }), 'utf8');

    const out2 = await makeSimpleAdapter().start(
      {
        runId: 'run-review-degraded',
        runsDir,
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
        sourceRun: {
          runId: emptyRunId,
          projectId: 'agy-overseer',
          projectRoot: 'D:\\repos\\demo-app',
          status: 'failed',
          reason: 'turn_failed',
          title: '失败来源',
          worktree: null,
          result: { diffPath: emptyDiff, filesPath: emptyFiles, reportPath: outsideSecret, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: emptyRunId, title: '失败来源核查', prompt: '请排查为何失败。' },
      },
      makeCtx(),
    ).done;

    assert.equal(out2.status, 'completed', '来源缺 report.md / 非空 diff.patch 时应降级继续投递而非阻断');
    const prompt2 = seenPrompts[1];
    assert.ok(prompt2.includes('[来源状态] status=failed · reason=turn_failed'));
    assert.ok(prompt2.includes('[来源材料缺口]'));
    assert.ok(prompt2.includes('diff.patch 为空'));
    assert.ok(prompt2.includes('report.md 路径越界'));
    assert.ok(!prompt2.includes('OUTSIDE_SECRET_SHOULD_NOT_LEAK'), '越界 reportPath 必须被拒绝读取');

    // 11c) 无 sourceRunId 的 review 也不再阻断
    const out3 = await makeSimpleAdapter().start(
      {
        runId: 'run-review-no-source',
        runsDir,
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
        input: { purpose: 'review', title: '独立审查', prompt: '直接审查当前工作区。' },
      },
      makeCtx(),
    ).done;
    assert.equal(out3.status, 'completed');
    assert.equal(seenPrompts[2], '直接审查当前工作区。');

    // 11d) 来源跨项目或跨根目录必须阻断
    const mismatchAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => { throw new Error('跨根来源阻断后不应连接 Codex'); },
    });
    const out4 = await mismatchAdapter.start(
      {
        runId: 'run-src-cross-root',
        runsDir,
        project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
        sourceRun: {
          runId: sourceRunId,
          projectId: 'agy-overseer',
          projectRoot: 'W:\\other\\root',
          status: 'completed',
          title: '跨根来源',
          result: {},
        },
        input: { purpose: 'research', sourceRunId, title: '跨根校验', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(out4.status, 'blocked');
    assert.equal(out4.reason, 'source_project_mismatch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. buildCodexEnv 环境清洗 & defaultConnect 实测：固定无 -c 参数、排空脱敏 4KB stderr、异步 onRequest 异常回 -32603', async () => {
  // 12a) buildCodexEnv 纯函数校验
  const sanitized = buildCodexEnv({
    PATH: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\tester',
    CODEX_HOME: 'C:\\Users\\tester\\.codex',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    antigravity_extra: 'hidden',
    PLUGIN_DATA: 'C:\\secret\\data',
    plugin_root: 'C:\\secret\\root',
    PLUGIN_DATA_EXTRA: 'keep-me',
    AGY_OVERSEER_WORKER_ROLE: 'wrong-role',
  });
  assert.equal(sanitized.PATH, 'C:\\Windows\\System32');
  assert.equal(sanitized.CODEX_HOME, 'C:\\Users\\tester\\.codex');
  assert.equal(sanitized.PLUGIN_DATA_EXTRA, undefined);
  assert.equal(sanitized.AGY_OVERSEER_WORKER_ROLE, 'gpt');
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in sanitized, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in sanitized, false);
  assert.equal('antigravity_extra' in sanitized, false);
  assert.equal('PLUGIN_DATA' in sanitized, false);
  assert.equal('plugin_root' in sanitized, false);

  // 12b) 真实子进程测试 defaultConnect（Node 执行工作目录下的 app-server 脚本）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-default-conn-'));
  try {
    const fakeAppServer = path.join(tmpDir, 'app-server');
    const scriptBody = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const receivedResponses = {};
let waitRes = null;

// 持续写入 > 8KB stderr（含敏感凭据），验证排空不阻塞 + 4KB 脱敏尾部
process.stderr.write('HEAD_NOISE '.repeat(600) + '\\n');
process.stderr.write('Authorization: Bearer super_secret_token_999 sk-secretkey1234567890 AIzaSyTestFakeKey1234567890 ANTIGRAVITY_CSRF_TOKEN=leak123 ANTIGRAVITY_COLON_SECRET: colon_leak_999\\n');
process.stderr.write('TAIL_MARKER_OK\\n');

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'inspect') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        argv: process.argv.slice(2),
        role: process.env.AGY_OVERSEER_WORKER_ROLE || null,
        hasCsrf: 'ANTIGRAVITY_CSRF_TOKEN' in process.env,
        hasPluginData: 'PLUGIN_DATA' in process.env,
        hasPluginRoot: 'PLUGIN_ROOT' in process.env,
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'trigger_server_requests') {
    waitRes = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-throw', method: 'boom/async', params: {} }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-unhandled', method: 'unknown/method', params: {} }) + '\\n');
    return;
  }
  if (msg.id === 'srv-throw' || msg.id === 'srv-unhandled') {
    receivedResponses[msg.id] = msg;
    if (receivedResponses['srv-throw'] && receivedResponses['srv-unhandled'] && waitRes !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: waitRes, result: receivedResponses }) + '\\n');
      waitRes = null;
    }
  }
});
`;
    fs.writeFileSync(fakeAppServer, scriptBody, 'utf8');

    const conn = defaultConnect({
      exe: process.execPath,
      cwd: tmpDir,
      env: {
        ...process.env,
        ANTIGRAVITY_CSRF_TOKEN: 'must-strip',
        PLUGIN_DATA: 'must-strip',
        PLUGIN_ROOT: 'must-strip',
      },
      rpcTimeoutMs: 5_000,
    });

    try {
      conn.onRequest((req) => {
        if (req.method === 'boom/async') {
          return Promise.reject(new Error('handler exploded asynchronously'));
        }
        return undefined;
      });

      const info = await conn.request('inspect', {});
      assert.deepEqual(info.argv, ['--listen', 'stdio://'], 'defaultConnect 必须固定传 [app-server, --listen, stdio://]，无 -c 参数');
      assert.equal(info.role, 'gpt');
      assert.equal(info.hasCsrf, false);
      assert.equal(info.hasPluginData, false);
      assert.equal(info.hasPluginRoot, false);

      const srvReplies = await conn.request('trigger_server_requests', {});
      assert.equal(srvReplies['srv-throw'].error.code, -32603, '异步 onRequest 抛错必须返回 -32603');
      assert.ok(srvReplies['srv-throw'].error.message.includes('handler exploded'));
      assert.equal(srvReplies['srv-unhandled'].error.code, -32601, '未处理 serverRequest 必须返回 -32601');

      const tail = conn.getStderrTail();
      assert.ok(Buffer.byteLength(tail, 'utf8') <= 4096, 'stderr 尾部必须限制在 4 KB 以内');
      assert.ok(tail.includes('TAIL_MARKER_OK'));
      assert.ok(!tail.includes('super_secret_token_999'), 'Bearer 令牌必须脱敏');
      assert.ok(!tail.includes('sk-secretkey1234567890'), 'API key 必须脱敏');
      assert.ok(!tail.includes('AIzaSyTestFakeKey1234567890'), 'AIza key 必须脱敏');
      assert.ok(!tail.includes('leak123'), 'ANTIGRAVITY_*= 值必须脱敏');
      assert.ok(!tail.includes('colon_leak_999'), 'ANTIGRAVITY_*: 值必须脱敏');
    } finally {
      await conn.close();
      // 关闭后 notify 不应抛错
      assert.doesNotThrow(() => conn.notify('after/close', {}));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. Batch 1 移除策略硬拦截（policy_mismatch）：各类 sandbox/approvalPolicy/approvalsReviewer 回显仅诚实记录 observed 并继续完成', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-policy-'));
  try {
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
        connect: () =>
          createCodexRpcMock(
            { 'thread/start': tc.res },
            { threadId: tc.res.thread.id, turnId: 'turn-ok', completeTurn: true, finalText: '诚实披露完成' },
          ),
      });
      const out = await adapter.start(
        {
          runId: 'run-pol-obs-' + tc.label.replace(/\W+/g, '_'),
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', title: tc.label, prompt: '测试' },
        },
        makeCtx(),
      ).done;
      assert.equal(out.status, 'completed', tc.label);
      if (tc.expectedSandbox) assert.equal(out.binding.observed.sandbox, tc.expectedSandbox);
      if (tc.expectedPolicy) assert.equal(out.binding.observed.approvalPolicy, tc.expectedPolicy);
      if (tc.expectedReviewer) assert.equal(out.binding.observed.approvalsReviewer, tc.expectedReviewer);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. Batch 1 移除目录归属硬拦截：不同 cwd/projectRoot 与盘符根均不阻断续聊', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-dir-'));
  try {
    for (const tc of [
      { id: 't-parent-cwd', cwd: 'D:\\repos', projectRoot: 'D:\\repos' },
      { id: 't-sibling-cwd', cwd: 'W:\\other', projectRoot: 'W:\\other' },
      { id: 't-grouped', cwd: 'D:\\repos\\demo-app\\src', projectRoot: 'D:\\repos' },
    ]) {
      const adapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/resume': {
                projectRoot: tc.projectRoot,
                thread: { id: tc.id, status: 'idle', cwd: tc.cwd },
              },
            },
            { threadId: tc.id, turnId: 'turn-g', completeTurn: true, finalText: '放行' },
          ),
      });
      const out = await adapter.start(
        {
          runId: `run-${tc.id}`,
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
          input: { purpose: 'research', title: tc.id, prompt: '测试', threadId: tc.id },
        },
        makeCtx(),
      ).done;
      assert.equal(out.status, 'completed', tc.id);
    }

    const driveRootAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {},
          { threadId: 't-drive', cwd: 'W:\\dev\\repo', turnId: 'turn-d', completeTurn: true, finalText: '盘符根匹配通过' },
        ),
    });
    const driveOut = await driveRootAdapter.start(
      {
        runId: 'run-drive-root',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'drive-w', root: 'W:\\' },
        input: { purpose: 'research', title: '盘符根', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(driveOut.status, 'completed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('15. Guardian 观测、fileChange 文案、全套类型化 serverRequest 响应与 warnings Set 去重', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-guardian-'));
  try {
    let now = 1_000;
    const srvReplies = {};
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => now,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': (_params, { emit, serverRequest }) => {
              setImmediate(async () => {
                now += 500;
                emit('item/started', { turnId: 'turn-g', item: { id: 'fc1', type: 'fileChange' } });
                now += 500;
                emit('item/autoApprovalReview/started', { turnId: 'turn-g', itemId: 'fc1' });
                now += 500;
                emit('item/autoApprovalReview/completed', { turnId: 'turn-g', itemId: 'fc1', decision: 'approve' });
                now += 500;
                emit('autoApprovalReview/strictReviewRequired', { threadId: 't-guard' });

                srvReplies.cmdApproval = await serverRequest('item/commandExecution/requestApproval', { turnId: 'turn-g' });
                srvReplies.fileApproval = await serverRequest('item/fileChange/requestApproval', { turnId: 'turn-g' });
                srvReplies.permApproval = await serverRequest('item/permissions/requestApproval', { turnId: 'turn-g' });
                srvReplies.userInput = await serverRequest('item/tool/requestUserInput', { turnId: 'turn-g' });
                srvReplies.elicitation = await serverRequest('mcpServer/elicitation/request', { turnId: 'turn-g' });
                srvReplies.toolCall = await serverRequest('item/tool/call', { turnId: 'turn-g' });
                srvReplies.unknown = await serverRequest('custom/unsupported', { turnId: 'turn-g' });

                emit('turn/steered', { turnId: 'turn-g' });
                emit('turn/completed', {
                  turnId: 'turn-g',
                  turn: { id: 'turn-g', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Guardian 与审批降级完成' }] },
                });
              });
              return { turn: { id: 'turn-g' } };
            },
          },
          { threadId: 't-guard' },
        ),
    });

    const ctx = makeCtx();
    const out = await adapter.start(
      {
        runId: 'run-guardian',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: 'Guardian观测', prompt: '测试' },
      },
      ctx,
    ).done;

    assert.equal(out.status, 'completed');
    assert.equal(srvReplies.cmdApproval.error?.code, -32000);
    assert.match(srvReplies.cmdApproval.error?.message, /interaction_unavailable/);
    assert.equal(srvReplies.fileApproval.error?.code, -32000);
    assert.equal(srvReplies.permApproval.error?.code, -32000);
    assert.equal(srvReplies.userInput.error?.code, -32000);
    assert.equal(srvReplies.elicitation.error?.code, -32000);
    assert.equal(srvReplies.toolCall.error?.code, -32000);
    assert.equal(srvReplies.unknown.error.code, -32601);
    assert.ok(!srvReplies.unknown.error.message.includes('read-only'));

    // warnings Set 去重：多次交互请求只保留 1 个 interaction_unavailable
    assert.deepEqual(out.result.warnings, ['interaction_unavailable', 'human_steered']);
    assert.ok(ctx.progresses.some((p) => p.activityText.includes('修改项目文件')));
    assert.ok(ctx.progresses.some((p) => p.activityText.includes('Guardian 正在自动审查')));
    assert.ok(ctx.progresses.some((p) => p.activityText.includes('Guardian 自动审查已完成')));
    assert.ok(ctx.progresses.some((p) => p.activityText.includes('严格审查')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. findTargetTurn 与活跃度驱动超时：活跃事件续命、静默探活与超限超时、硬上限兜底、断线 1× roConn 快败', async () => {
  // 16a) findTargetTurn 返回原始 turn（包含 inProgress / active）
  const activeTurn = findTargetTurn(
    [{ id: 't1', status: 'completed' }, { id: 't2', status: 'inProgress' }],
    't2',
  );
  assert.deepEqual(activeTurn, { id: 't2', status: 'inProgress' });
  assert.equal(findTargetTurn([{ id: 't1', status: 'completed' }], 'missing'), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-activity-'));
  try {
    // 16b) 活跃事件（delta / Guardian，含无 turnId）持续刷新 lastActivityAt，超过 idleProbeMs 不触发探活并正常完成
    let activeProbes = 0;
    const activeAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 60,
      maxSilentProbes: 1,
      maxRunMs: 1_000,
      rpcTimeoutMs: 500,
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) activeProbes += 1;
              return { thread: { id: 't-act', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              setTimeout(() => emit('item/agentMessage/delta', { turnId: 'turn-act', delta: 'tick1' }), 25);
              setTimeout(() => emit('item/autoApprovalReview/started', { threadId: 't-act' }), 55);
              setTimeout(() => emit('turn/plan/updated', { turnId: 'turn-act' }), 85);
              setTimeout(() => {
                emit('turn/completed', {
                  turnId: 'turn-act',
                  turn: { id: 'turn-act', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '长任务活跃完成' }] },
                });
              }, 115);
              return { turn: { id: 'turn-act' } };
            },
          },
          { threadId: 't-act' },
        ),
    });
    const activeOut = await activeAdapter.start(
      {
        runId: 'run-act-alive',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '活跃续命', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(activeOut.status, 'completed');
    assert.equal(activeProbes, 0, '持续活跃时不应触发静默探活 thread/read');

    // 16c) 静默超时：第 1 次探活见 inProgress 后再等 1 轮，第 2 次仍 inProgress（且无关轮次事件不得续命）→ unknown / turn_timeout
    let silentReadCount = 0;
    const silentAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 40,
      maxSilentProbes: 1,
      maxRunMs: 1_000,
      rpcTimeoutMs: 500,
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) {
                silentReadCount += 1;
                return { thread: { id: 't-silent', turns: [{ id: 'turn-silent', status: 'inProgress', items: [] }] } };
              }
              return { thread: { id: 't-silent', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              // 发送其他 turnId 与其他 threadId 的噪声事件，绝不应刷新当前轮 lastActivityAt
              setTimeout(() => {
                emit('item/agentMessage/delta', { turnId: 'other-turn', delta: 'noise' });
                emit('item/agentMessage/delta', { threadId: 'other-thread', delta: 'noise' });
              }, 20);
              return { turn: { id: 'turn-silent' } };
            },
          },
          { threadId: 't-silent' },
        ),
    });
    const silentOut = await silentAdapter.start(
      {
        runId: 'run-silent-timeout',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '静默超时', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(silentOut.status, 'unknown');
    assert.equal(silentOut.reason, 'turn_timeout');
    assert.equal(silentReadCount, 2, 'maxSilentProbes=1 时应发 2 次静默探活后落 turn_timeout');

    // 16d) 达到 hardDeadlineAt (maxRunMs) 时即使持续活跃也强制落 unknown / turn_timeout
    let hardReads = 0;
    const hardAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 500,
      maxSilentProbes: 1,
      maxRunMs: 70,
      rpcTimeoutMs: 500,
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': (params) => {
              if (params.includeTurns === true) {
                hardReads += 1;
                return { thread: { id: 't-hard', turns: [{ id: 'turn-hard', status: 'inProgress', items: [] }] } };
              }
              return { thread: { id: 't-hard', status: 'idle' } };
            },
            'turn/start': (_params, { emit }) => {
              const iv = setInterval(() => emit('item/agentMessage/delta', { turnId: 'turn-hard', delta: 'alive' }), 15);
              setTimeout(() => clearInterval(iv), 120);
              return { turn: { id: 'turn-hard' } };
            },
          },
          { threadId: 't-hard' },
        ),
    });
    const hardOut = await hardAdapter.start(
      {
        runId: 'run-hard-deadline',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '硬上限', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(hardOut.status, 'unknown');
    assert.equal(hardOut.reason, 'turn_timeout');
    assert.equal(hardReads, 1);

    // 16e) !connAlive 断线快败：绝不进恢复窗，仅做 1× roConn thread/read，非终态立即落 unknown / connection_lost
    let connectCalls = 0;
    let roReads = 0;
    let roConnRef = null;
    const dropAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 5_000,
      maxSilentProbes: 3,
      maxRunMs: 10_000,
      rpcTimeoutMs: 500,
      connect: () => {
        connectCalls += 1;
        if (connectCalls === 1) {
          return createCodexRpcMock(
            {
              'turn/start': (_params, { disconnect }) => {
                setTimeout(() => disconnect('exit=1'), 15);
                return { turn: { id: 'turn-drop' } };
              },
            },
            { threadId: 't-drop' },
          );
        }
        roConnRef = createCodexRpcMock(
          {
            initialize: {},
            'thread/read': (params) => {
              roReads += 1;
              assert.equal(params.includeTurns, true);
              return { thread: { id: 't-drop', turns: [{ id: 'turn-drop', status: 'inProgress', items: [] }] } };
            },
          },
          { useDefaults: false, onUnexpected: (method) => { throw new Error('roConn 不应调用 ' + method); } },
        );
        return roConnRef;
      },
    });
    const dropStartedAt = Date.now();
    const dropOut = await dropAdapter.start(
      {
        runId: 'run-drop',
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', title: '断线快败', prompt: '测试' },
      },
      makeCtx(),
    ).done;
    assert.equal(dropOut.status, 'unknown');
    assert.equal(dropOut.reason, 'connection_lost');
    assert.equal(connectCalls, 2, '断线后仅建立 1 次 roConn 核查');
    assert.equal(roReads, 1);
    assert.equal(roConnRef.sentRequests.find((r) => r.method === 'initialize')?.params?.clientInfo?.version, OVERSEER_VERSION);
    assert.ok(roConnRef.closeCalls >= 1, 'roConn 必须关闭');
    assert.ok(Date.now() - dropStartedAt < 1_000, '断线后必须立刻收敛，绝不等待恢复窗');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. reconcileRun：只读 thread/read 不 resume、4096 字节 UTF-8 安全截断、turn_unbound 摘要、超时预算与连接关闭', async () => {
  // 17a) 终态超长中文终稿 → hasFinalReply=true + 4096 字节截断 + 不调用 thread/resume + 确保 close()
  const longChinese = '这是一段用于测试字节上限截断的中文回复内容。'.repeat(120);
  assert.ok(Buffer.byteLength(longChinese, 'utf8') > 4096);
  let conn1;
  const adapter1 = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn1 = createCodexRpcMock(
        {
          initialize: {},
          'thread/read': (params) => {
            assert.equal(params.threadId, 'th-rec-1');
            assert.equal(params.includeTurns, true);
            return {
              thread: {
                id: 'th-rec-1',
                status: 'idle',
                turns: [{
                  id: 'turn-rec-1',
                  status: 'completed',
                  items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: longChinese }],
                }],
              },
            };
          },
        },
        { useDefaults: false, onUnexpected: (method) => { throw new Error('reconcileRun 严禁调用 ' + method); } },
      );
      return conn1;
    },
  });

  const rec1 = await adapter1.reconcileRun({
    runId: 'run-rec-1',
    project: { projectId: 'dev', root: 'W:\\dev' },
    threadId: 'th-rec-1',
    turnId: 'turn-rec-1',
    timeoutMs: 2_000,
  });
  assert.equal(rec1.runId, 'run-rec-1');
  assert.equal(rec1.threadId, 'th-rec-1');
  assert.equal(rec1.turnId, 'turn-rec-1');
  assert.equal(rec1.observedStatus, 'completed');
  assert.equal(rec1.hasFinalReply, true);
  assert.equal(rec1.replyTruncated, true);
  assert.ok(Buffer.byteLength(rec1.replyExcerpt, 'utf8') <= 4096, 'replyExcerpt 绝不能超过 4096 字节');
  assert.ok(!rec1.replyExcerpt.includes('\uFFFD'), '截断不得破坏 UTF-8 多字节字符');
  assert.ok(rec1.preview.length > 0);
  assert.equal(conn1.sentRequests.find((r) => r.method === 'initialize')?.params?.clientInfo?.version, OVERSEER_VERSION);
  assert.equal(conn1.sentRequests.some((r) => r.method === 'thread/resume'), false);
  assert.ok(conn1.closeCalls >= 1, 'reconcileRun 退出前必须关闭连接');

  // 17b) turnId 为空 → observedStatus='turn_unbound' + 线程/最新轮次摘要
  let conn2;
  const adapter2 = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn2 = createCodexRpcMock(
        {
          initialize: {},
          'thread/read': {
            thread: {
              id: 'th-rec-2',
              status: 'idle',
              turns: [
                { id: 't-old', status: 'completed', items: [] },
                { id: 't-latest', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '最新一轮结论' }] },
              ],
            },
          },
        },
        { useDefaults: false },
      );
      return conn2;
    },
  });

  const rec2 = await adapter2.reconcileRun({
    runId: 'run-rec-2',
    project: { projectId: 'dev', root: 'W:\\dev' },
    threadId: 'th-rec-2',
    turnId: null,
  });
  assert.equal(rec2.observedStatus, 'turn_unbound');
  assert.equal(rec2.hasFinalReply, false);
  assert.equal(rec2.turnId, null);
  assert.ok(rec2.message.includes('idle'));
  assert.ok(rec2.message.includes('t-latest'));
  assert.ok(rec2.message.includes('最新一轮结论'));
  assert.ok(conn2.closeCalls >= 1);

  // 17c) 目标轮次仍在运行中 → observedStatus='inProgress', hasFinalReply=false
  const adapter3 = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          initialize: {},
          'thread/read': {
            thread: {
              id: 'th-rec-3',
              status: 'active',
              turns: [{ id: 'turn-running', status: 'inProgress', items: [] }],
            },
          },
        },
        { useDefaults: false },
      ),
  });
  const rec3 = await adapter3.reconcileRun({
    runId: 'run-rec-3',
    project: { projectId: 'dev', root: 'W:\\dev' },
    threadId: 'th-rec-3',
    turnId: 'turn-running',
  });
  assert.equal(rec3.observedStatus, 'inProgress');
  assert.equal(rec3.hasFinalReply, false);
  assert.equal(rec3.replyExcerpt, '');
  assert.equal(rec3.replyTruncated, false);

  // 17d) 严格遵守总预算 timeoutMs 并确保关闭连接
  let conn4;
  const adapter4 = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn4 = createCodexRpcMock(
        {
          initialize: {},
          'thread/read': () => new Promise(() => {}), // 永久挂起，验证总预算硬切断
        },
        { useDefaults: false },
      );
      return conn4;
    },
  });
  const startedAt = Date.now();
  const rec4 = await adapter4.reconcileRun({
    runId: 'run-rec-timeout',
    project: { projectId: 'dev', root: 'W:\\dev' },
    threadId: 'th-rec-4',
    turnId: 'turn-4',
    timeoutMs: 80,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(rec4.observedStatus, 'timeout');
  assert.equal(rec4.hasFinalReply, false);
  assert.ok(elapsed < 1_000, 'reconcileRun 必须严格遵守 timeoutMs 总预算，实测耗时=' + elapsed + 'ms');
  assert.ok(conn4.closeCalls >= 1, '超时后也必须关闭连接');
});

test('18. v2.3 prepareSourceContext：direct 来源绝不报 diff.patch 缺口（含失败/未知）；worktree 严格空 Diff 豁免与反例拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-v23-src-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_LEAK', 'utf8');

    const seenPrompts = [];
    const makeAdapter = () =>
      createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (params, { emit }) => {
                seenPrompts.push(params.input[0].text);
                queueMicrotask(() => {
                  emit('turn/completed', {
                    turnId: 't-v23',
                    turn: { id: 't-v23', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '核查完成' }] },
                  });
                });
                return { turn: { id: 't-v23' } };
              },
            },
            { threadId: 'thread-v23-' + seenPrompts.length },
          ),
      });

    // 18a) direct 成功来源：注入 [来源执行位置]，有 report.md 时零缺口且不提 diff.patch
    const directOkId = 'src-direct-ok';
    const directOkDir = path.join(runsDir, directOkId);
    fs.mkdirSync(directOkDir, { recursive: true });
    const directReport = path.join(directOkDir, 'report.md');
    fs.writeFileSync(directReport, 'DIRECT_REPORT_BODY', 'utf8');

    const r1 = await makeAdapter().start(
      {
        runId: 'run-ref-direct-ok',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: directOkId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'direct',
          status: 'completed',
          reason: 'completed',
          title: '直写完成',
          worktree: null,
          result: { reportPath: directReport, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: directOkId, title: '审查直写', prompt: '请审查直写结果' },
      },
      makeCtx(),
    ).done;
    assert.equal(r1.status, 'completed');
    const p1 = seenPrompts.at(-1);
    assert.ok(p1.includes('[来源执行位置] 主工作区直写（仅冻结运行报告；当前工作区可能已演进）'));
    assert.ok(p1.includes('DIRECT_REPORT_BODY'));
    assert.equal(p1.includes('[来源材料缺口]'), false);
    assert.equal(p1.includes('diff.patch'), false);

    // 18b) direct 失败/未知来源（无 report.md）：缺口仅报缺少 report.md，绝不提 diff.patch
    const r2 = await makeAdapter().start(
      {
        runId: 'run-ref-direct-fail',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: 'src-direct-fail',
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'direct',
          status: 'failed',
          reason: 'acp_failed',
          title: '直写失败',
          worktree: null,
          result: {},
        },
        input: { purpose: 'research', sourceRunId: 'src-direct-fail', title: '排查直写失败', prompt: '分析失败原因' },
      },
      makeCtx(),
    ).done;
    assert.equal(r2.status, 'completed');
    const p2 = seenPrompts.at(-1);
    assert.ok(p2.includes('[来源执行位置] 主工作区直写（仅冻结运行报告；当前工作区可能已演进）'));
    assert.ok(p2.includes('[来源材料缺口]') && p2.includes('来源运行未提供 report.md'));
    assert.equal(p2.includes('diff.patch'), false, 'direct 失败来源绝不可因无 diff.patch 报缺口');

    // 18c) worktree 纯新增文件且空 Diff：满足全部 6 条件 -> 豁免空 Diff 缺口并注记，且保留 report 越界缺口
    const wtAddedOnlyId = 'src-wt-added-only';
    const wtAddedDir = path.join(runsDir, wtAddedOnlyId);
    fs.mkdirSync(wtAddedDir, { recursive: true });
    const wtDiff = path.join(wtAddedDir, 'diff.patch');
    const wtFiles = path.join(wtAddedDir, 'files.json');
    const wtAddedA = path.join(wtAddedDir, 'added', 'src', 'fresh.mjs');
    fs.mkdirSync(path.dirname(wtAddedA), { recursive: true });
    const wtReport = path.join(wtAddedDir, 'report.md');
    fs.writeFileSync(wtDiff, '', 'utf8');
    fs.writeFileSync(wtAddedA, 'export const fresh = 1;\n', 'utf8');
    fs.writeFileSync(wtReport, '已新增文件', 'utf8');
    fs.writeFileSync(
      wtFiles,
      JSON.stringify({
        changed: [],
        added: ['src/fresh.mjs'],
        deleted: [],
        addedFiles: [{ path: 'src/fresh.mjs', frozenPath: wtAddedA }],
      }),
      'utf8',
    );

    const r3 = await makeAdapter().start(
      {
        runId: 'run-ref-wt-exempt',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: wtAddedOnlyId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'worktree',
          status: 'completed',
          reason: 'completed',
          title: '纯新增实现',
          worktree: 'W:\\wt\\added',
          result: { diffPath: wtDiff, filesPath: wtFiles, reportPath: wtReport, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: wtAddedOnlyId, title: '审查纯新增', prompt: '审查新增文件' },
      },
      makeCtx(),
    ).done;
    assert.equal(r3.status, 'completed');
    const p3 = seenPrompts.at(-1);
    assert.ok(p3.includes('清单仅含新增文件，Diff 为空，见新增文件内容摘录'));
    assert.ok(p3.includes('export const fresh = 1;'));
    assert.equal(p3.includes('[来源材料缺口]'), false);

    // 18d) 纯新增但 report.md 越界：豁免空 Diff 缺口的同时必须保留 report.md 越界缺口
    await makeAdapter().start(
      {
        runId: 'run-ref-wt-exempt-keep-gap',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: wtAddedOnlyId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'worktree',
          status: 'completed',
          reason: 'completed',
          title: '纯新增但报告越界',
          worktree: 'W:\\wt\\added',
          result: { diffPath: wtDiff, filesPath: wtFiles, reportPath: outsideSecret, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: wtAddedOnlyId, title: '保留越界缺口', prompt: '审查' },
      },
      makeCtx(),
    ).done;
    const p4 = seenPrompts.at(-1);
    assert.ok(p4.includes('清单仅含新增文件，Diff 为空，见新增文件内容摘录'));
    assert.equal(p4.includes('diff.patch 为空'), false);
    assert.ok(p4.includes('[来源材料缺口]') && p4.includes('report.md 路径越界'));
    assert.equal(p4.includes('OUTSIDE_SECRET_DO_NOT_LEAK'), false);

    // 18e) 反例 1：addedFiles 未覆盖全部 files.added 清单 -> 不豁免，必须保留 diff.patch 为空缺口
    const wtPartialId = 'src-wt-partial';
    const wtPartialDir = path.join(runsDir, wtPartialId);
    fs.mkdirSync(wtPartialDir, { recursive: true });
    const wtPartialDiff = path.join(wtPartialDir, 'diff.patch');
    const wtPartialFiles = path.join(wtPartialDir, 'files.json');
    const wtPartialAdded = path.join(wtPartialDir, 'added', 'src', 'a.mjs');
    fs.mkdirSync(path.dirname(wtPartialAdded), { recursive: true });
    fs.writeFileSync(wtPartialDiff, '', 'utf8');
    fs.writeFileSync(wtPartialAdded, 'export const a = 1;', 'utf8');
    fs.writeFileSync(
      wtPartialFiles,
      JSON.stringify({
        changed: [],
        added: ['src/a.mjs', 'src/b.mjs'],
        deleted: [],
        addedFiles: [{ path: 'src/a.mjs', frozenPath: wtPartialAdded }],
      }),
      'utf8',
    );
    await makeAdapter().start(
      {
        runId: 'run-ref-wt-partial',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: wtPartialId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'worktree',
          status: 'completed',
          title: '清单不完整',
          worktree: 'W:\\wt\\partial',
          result: { diffPath: wtPartialDiff, filesPath: wtPartialFiles, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: wtPartialId, title: '覆盖校验', prompt: '审查' },
      },
      makeCtx(),
    ).done;
    const p5 = seenPrompts.at(-1);
    assert.equal(p5.includes('清单仅含新增文件，Diff 为空'), false);
    assert.ok(p5.includes('diff.patch 为空'));

    // 18f) 反例 2：diff.patch 本身路径越界 -> 绝不豁免，必须保留 diff.patch 越界缺口
    await makeAdapter().start(
      {
        runId: 'run-ref-wt-diff-outside',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        sourceRun: {
          runId: wtAddedOnlyId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          isolation: 'worktree',
          status: 'completed',
          title: 'diff 越界',
          worktree: 'W:\\wt\\added',
          result: { diffPath: outsideSecret, filesPath: wtFiles, reportPath: wtReport, evidence: [] },
        },
        input: { purpose: 'review', sourceRunId: wtAddedOnlyId, title: 'diff 越界校验', prompt: '审查' },
      },
      makeCtx(),
    ).done;
    const p6 = seenPrompts.at(-1);
    assert.equal(p6.includes('清单仅含新增文件，Diff 为空'), false);
    assert.ok(p6.includes('diff.patch 路径越界'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. v2.4.0 沙龙专属线程守卫：expectedLastTurnId 匹配放行并透传 rawPrompt，遇外部人工新轮次立即 blocked/external_thread_activity 停投', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-salon-'));
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  try {
    // 19a) 外部人工在 Codex Desktop 新增 turn-ext-99：恢复前只读 thread/read 捕获并立即停投，绝不调用 thread/resume 或 turn/start
    let blockedConn = null;
    const adapterBlocked = createCodexGpt({
      resolveExe: async () => 'codex.exe',
      connect: () => {
        blockedConn = createCodexRpcMock(
          {
            initialize: {},
            'thread/read': {
              thread: {
                id: 'thread-salon-exclusive',
                cwd: 'W:\\dev',
                status: 'idle',
                turns: [
                  { id: 'turn-salon-1', status: 'completed' },
                  { id: 'turn-ext-99', status: 'completed' },
                ],
              },
            },
          },
          { useDefaults: false, onUnexpected: (method) => { throw new Error('不应执行 ' + method); } },
        );
        return blockedConn;
      },
    });

    const outBlocked = await adapterBlocked.start(
      {
        runId: 'run-salon-gpt-blocked',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', threadId: 'thread-salon-exclusive', title: 'Salon: 测试', prompt: 'ignored' },
        rawPrompt: 'RAW_SALON_GPT_PROMPT',
        expectedLastTurnId: 'turn-salon-1',
      },
      makeCtx(),
    ).done;

    assert.equal(outBlocked.status, 'blocked');
    assert.equal(outBlocked.reason, 'external_thread_activity');
    assert.equal(blockedConn.calls.some((c) => c.method === 'thread/resume'), false);
    assert.equal(blockedConn.calls.some((c) => c.method === 'turn/start'), false);
    assert.equal(
      blockedConn.calls.some((c) => c.method === 'thread/read' && c.params?.includeTurns === true),
      true,
    );

    // 19b) 最新轮次精确匹配 expectedLastTurnId：正常 thread/resume 并原样发送 rawPrompt
    const okPrompts = [];
    const adapterOk = createCodexGpt({
      resolveExe: async () => 'codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'thread/read': {
              thread: {
                id: 'thread-salon-exclusive',
                cwd: 'W:\\dev',
                status: 'idle',
                turns: [{ id: 'turn-salon-1', status: 'completed' }],
              },
            },
            'thread/resume': {
              ...VALID_V22_POLICY,
              thread: { id: 'thread-salon-exclusive', cwd: 'W:\\dev', ...VALID_V22_POLICY },
            },
            'turn/start': (params, { emit }) => {
              okPrompts.push(params.input[0].text);
              queueMicrotask(() => {
                emit('turn/completed', {
                  turnId: 'turn-salon-2',
                  turn: {
                    id: 'turn-salon-2',
                    status: 'completed',
                    items: [{ id: 'm2', type: 'agentMessage', phase: 'final_answer', text: '续轮正常完成' }],
                  },
                });
              });
              return { turn: { id: 'turn-salon-2' } };
            },
          },
          { threadId: 'thread-salon-exclusive' },
        ),
    });

    const outOk = await adapterOk.start(
      {
        runId: 'run-salon-gpt-ok',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'research', threadId: 'thread-salon-exclusive', title: 'Salon: 测试', prompt: 'ignored' },
        rawPrompt: 'RAW_SALON_GPT_PROMPT_VERBATIM',
        expectedLastTurnId: 'turn-salon-1',
      },
      makeCtx(),
    ).done;

    assert.equal(outOk.status, 'completed');
    assert.equal(outOk.binding.turnId, 'turn-salon-2');
    assert.deepEqual(okPrompts, ['RAW_SALON_GPT_PROMPT_VERBATIM']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('20. P1-07 / P1-08 / P2-03：空线程连续性核验、连接关闭未确认退出升格 unknown、thread/name/set 失败不静默吞掉', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-p1-reg-'));
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    await t.test('20a. P1-07：已绑定 threadId 但 lastTurnId===null，外部首次轮次已完成 -> blocked / external_thread_activity', async () => {
      let connExt = null;
      const adapterExtFirst = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () => {
          connExt = createCodexRpcMock(
            {
              initialize: {},
              'thread/read': {
                thread: {
                  id: 'thread-empty-bound-1',
                  cwd: 'W:\\dev',
                  status: 'idle',
                  turns: [{ id: 'turn-human-first', status: 'completed' }],
                },
              },
            },
            { useDefaults: false, onUnexpected: (method) => { throw new Error('不应继续调用 ' + method); } },
          );
          return connExt;
        },
      });

      const outExtFirst = await adapterExtFirst.start(
        {
          runId: 'run-p107-blocked',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', threadId: 'thread-empty-bound-1', title: 'Salon: 空线程', prompt: 'ignored' },
          rawPrompt: 'RAW_EMPTY_THREAD_PROMPT',
          expectEmptyThreadHistory: true,
        },
        makeCtx(),
      ).done;
      assert.equal(outExtFirst.status, 'blocked');
      assert.equal(outExtFirst.reason, 'external_thread_activity');
      assert.equal(connExt.calls.some((c) => c.method === 'thread/read' && c.params?.includeTurns === true), true);
      assert.equal(connExt.calls.some((c) => c.method === 'turn/start'), false);
    });

    await t.test('20b. P1-07：thread/read 缺失 turns 字段（无法证明为空）-> blocked / external_thread_activity', async () => {
      const adapterMissingTurns = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: {},
              'thread/read': { thread: { id: 'thread-empty-bound-2', cwd: 'W:\\dev', status: 'idle' } },
            },
            { useDefaults: false, onUnexpected: (method) => { throw new Error('不应继续调用 ' + method); } },
          ),
      });
      const outMissingTurns = await adapterMissingTurns.start(
        {
          runId: 'run-p107-missing-turns',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', threadId: 'thread-empty-bound-2', title: 'Salon: 空线程', prompt: 'ignored' },
          rawPrompt: 'RAW_EMPTY_THREAD_PROMPT',
          expectEmptyThreadHistory: true,
        },
        makeCtx(),
      ).done;
      assert.equal(outMissingTurns.status, 'blocked');
      assert.equal(outMissingTurns.reason, 'external_thread_activity');
    });

    await t.test('20c. P1-07：turns 为显式空数组 [] -> 放行正常投递', async () => {
      const adapterEmptyOk = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/read': { thread: { id: 'thread-empty-bound-3', cwd: 'W:\\dev', status: 'idle', turns: [] } },
              'thread/resume': { ...VALID_V22_POLICY, thread: { id: 'thread-empty-bound-3', cwd: 'W:\\dev', ...VALID_V22_POLICY } },
            },
            { threadId: 'thread-empty-bound-3', turnId: 'turn-first-ok', completeTurn: true, finalText: '首轮成功' },
          ),
      });
      const outEmptyOk = await adapterEmptyOk.start(
        {
          runId: 'run-p107-empty-ok',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', threadId: 'thread-empty-bound-3', title: 'Salon: 空线程', prompt: 'ignored' },
          rawPrompt: 'RAW_EMPTY_THREAD_PROMPT',
          expectEmptyThreadHistory: true,
        },
        makeCtx(),
      ).done;
      assert.equal(outEmptyOk.status, 'completed');
      assert.equal(outEmptyOk.binding.turnId, 'turn-first-ok');
    });

    await t.test('20d. P1-08 + P2-03：conn.close() 未确认退出升格 unknown 且 thread/name/set 失败记告警与事件', async () => {
      const progressNotices = [];
      const adapterCloseFail = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/name/set': new Error('name_set_denied'),
            },
            {
              threadId: 'thread-close-fail',
              turnId: 'turn-close-fail-1',
              completeTurn: true,
              finalText: '需人类拍板。\n```salon-signal\n{"action":"ask_human","message":"请确认","question":"是否同意？"}\n```',
              close: async () => ({
                ok: false,
                exited: false,
                reason: 'process_exit_unverified',
                message: '终止进程后超时未确认退出',
              }),
            },
          ),
      });

      const ctxTrack = makeCtx();
      ctxTrack.progress = (activity, message, kind) => {
        progressNotices.push({ activity, message, kind });
      };
      const outCloseFail = await adapterCloseFail.start(
        {
          runId: 'run-p108-close-fail',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', title: 'Salon: 关闭测试', prompt: 'ignored' },
          rawPrompt: 'RAW_CLOSE_TEST',
        },
        ctxTrack,
      ).done;

      assert.equal(outCloseFail.status, 'unknown', '连接关闭未能证明进程退出时绝不能落 completed');
      assert.equal(outCloseFail.reason, 'process_exit_unverified');
      assert.ok(outCloseFail.result.warnings.includes('process_exit_unverified'));
      assert.ok(outCloseFail.result.warnings.includes('thread_name_set_failed'), 'thread/name/set 失败必须记入 warnings');
      assert.ok(progressNotices.some((n) => n.kind === 'notice' && String(n.message).includes('thread/name/set')));
    });

    await t.test('20e. P1-08：补读只读连接 roConn.close() 返回退出未核实 -> 升格 unknown / process_exit_unverified', async () => {
      let connSeq = 0;
      const adapterRoCloseFail = createCodexGpt({
        resolveExe: async () => 'codex.exe',
        connect: () => {
          connSeq += 1;
          if (connSeq === 1) {
            return createCodexRpcMock(
              {
                'turn/start': (_params, { disconnect }) => {
                  queueMicrotask(() => disconnect('eof'));
                  return { turn: { id: 'turn-ro-close-1' } };
                },
              },
              {
                threadId: 'thread-ro-close-fail',
                close: async () => ({ ok: true, exited: true }),
              },
            );
          }
          return createCodexRpcMock(
            {
              initialize: {},
              'thread/read': {
                thread: {
                  id: 'thread-ro-close-fail',
                  status: 'idle',
                  turns: [
                    {
                      id: 'turn-ro-close-1',
                      status: 'completed',
                      items: [
                        {
                          id: 'm-ro',
                          type: 'agentMessage',
                          phase: 'final_answer',
                          text: '补读成功。\n```salon-signal\n{"action":"ask_human","message":"补读请确认","question":"是否采纳？"}\n```',
                        },
                      ],
                    },
                  ],
                },
              },
            },
            {
              useDefaults: false,
              onUnexpected: (method) => { throw new Error('unexpected ro rpc ' + method); },
              close: async () => ({
                ok: false,
                exited: false,
                reason: 'process_exit_unverified',
                message: '补读只读 app-server 进程退出未核实',
              }),
            },
          );
        },
      });
      const outRoCloseFail = await adapterRoCloseFail.start(
        {
          runId: 'run-p108-ro-close-fail',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'research', title: 'Salon: 补读退出核实', prompt: 'ignored' },
          rawPrompt: 'RAW_RO_CLOSE_TEST',
        },
        makeCtx(),
      ).done;
      assert.equal(connSeq, 2, '应启动独立只读连接进行补读');
      assert.equal(outRoCloseFail.status, 'unknown', 'P1-08：补读连接退出未核实时绝不得落 completed');
      assert.equal(outRoCloseFail.reason, 'process_exit_unverified');
      assert.ok(outRoCloseFail.result.warnings.includes('process_exit_unverified'));
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('21. B2-04: readBoundedText 短读循环、defaultConnect.request stdin 不可写快拒与 silentProbe 跨截止不重复 RPC', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-b204-'));
  const runsDir = path.join(tmpDir, 'runs');
  const srcRunDir = path.join(runsDir, 'src-short-read');
  fs.mkdirSync(srcRunDir, { recursive: true });
  const reportFile = path.join(srcRunDir, 'report.md');
  const expectedText = '短读循环验证-ABCDEFGHIJKL-0123456789';
  fs.writeFileSync(reportFile, expectedText, 'utf8');

  try {
    // 21a) readBoundedText 短读循环（每次 fh.read 仅返回 4 字节）完整拼接上游报告
    const origOpen = fs.promises.open;
    const openMock = t.mock.method(fs.promises, 'open', async (p, flags, ...rest) => {
      const fh = await origOpen.call(fs.promises, p, flags, ...rest);
      if (path.resolve(String(p)).toLowerCase() === path.resolve(reportFile).toLowerCase()) {
        const origRead = fh.read.bind(fh);
        fh.read = (buf, offset, length, position) => origRead(buf, offset, Math.min(length, 4), position);
      }
      return fh;
    });
    let capturedPrompt = '';
    try {
      const adapterShort = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (params, { emit }) => {
                capturedPrompt = params.input?.[0]?.text || '';
                setTimeout(() => {
                  emit('turn/completed', {
                    threadId: 'th-short',
                    turnId: 'turn-short-1',
                    turn: {
                      id: 'turn-short-1',
                      status: 'completed',
                      items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '收到' }],
                    },
                  });
                }, 5);
                return { turn: { id: 'turn-short-1' } };
              },
            },
            { threadId: 'th-short' },
          ),
      });
      const outShort = await adapterShort.start(
        {
          runId: 'run-b204-short',
          runsDir,
          project: { projectId: 'dev', root: tmpDir },
          input: { purpose: 'review', sourceRunId: 'src-short-read', title: '短读审查', prompt: '审查' },
          sourceRun: {
            runId: 'src-short-read',
            projectId: 'dev',
            projectRoot: tmpDir,
            status: 'completed',
            isolation: 'direct',
            result: { reportPath: reportFile },
          },
        },
        makeCtx(),
      ).done;
      assert.equal(outShort.status, 'completed');
      assert.ok(capturedPrompt.includes(expectedText), '短读循环必须读完整个受限报告文本');
    } finally {
      openMock.mock.restore();
    }

    // 21b) defaultConnect.request 在子进程关闭或管道不可写时复用 safeWriteJson 立即清除定时器并 reject（不等超时）
    const fakeAppServer = path.join(tmpDir, 'app-server');
    fs.writeFileSync(fakeAppServer, 'process.exit(0);\n', 'utf8');
    const connQuickExit = defaultConnect({
      exe: process.execPath,
      cwd: tmpDir,
      rpcTimeoutMs: 5000,
    });
    const tStart = Date.now();
    await assert.rejects(
      () => connQuickExit.request('initialize', {}, 5000),
      /连接已断开|连接已关闭|stdin 不可写|写入失败/,
    );
    assert.ok(Date.now() - tStart < 1500, '不可写或断连时必须立即清除定时器并 reject，不得苦等 rpcTimeoutMs');
    await connQuickExit.close();

    // 21c) silentProbe 跨过 hardDeadlineAt 时：优先使用本次结果，不得回循环发第二次重复 thread/read RPC
    let nowMs = 1000;
    let turnStarted1 = false;
    let probeReadCalls = 0;
    const adapterCross = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => nowMs,
      idleProbeMs: 10,
      maxSilentProbes: 3,
      maxRunMs: 100,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': () => {
              turnStarted1 = true;
              // 等待阶段模拟时钟推进到 idleProbeMs（未到 hardDeadlineAt=1100）
              setTimeout(() => { nowMs = 1050; }, 5);
              return { turn: { id: 'turn-cross-1' } };
            },
            'thread/read': () => {
              if (!turnStarted1) {
                return { thread: { id: 'th-cross', status: 'idle' } };
              }
              probeReadCalls += 1;
              // 模拟本次探活 RPC 期间时钟跨过 hardDeadlineAt（1100）
              nowMs = 1200;
              return {
                thread: {
                  id: 'th-cross',
                  status: 'active',
                  turns: [{ id: 'turn-cross-1', status: 'inProgress', items: [] }],
                },
              };
            },
          },
          { threadId: 'th-cross' },
        ),
    });
    const outCross = await adapterCross.start(
      {
        runId: 'run-b204-cross-deadline',
        runsDir,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', prompt: '跨截止探活' },
      },
      makeCtx(),
    ).done;
    assert.equal(outCross.status, 'unknown');
    assert.equal(outCross.reason, 'turn_timeout');
    assert.equal(probeReadCalls, 1, 'silentProbe 跨过硬截止后必须复用本次结果，禁止重复发 thread/read RPC');

    // 21d) silentProbe 跨过 hardDeadlineAt 但当次探活已确认终态 -> 优先按终态 completed 收口且仅 1 次 thread/read
    let nowMs2 = 2000;
    let turnStarted2 = false;
    let probeReadCalls2 = 0;
    const adapterCrossDone = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => nowMs2,
      idleProbeMs: 10,
      maxSilentProbes: 3,
      maxRunMs: 100,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': () => {
              turnStarted2 = true;
              setTimeout(() => { nowMs2 = 2050; }, 5);
              return { turn: { id: 'turn-cross-done-1' } };
            },
            'thread/read': () => {
              if (!turnStarted2) {
                return { thread: { id: 'th-cross-done', status: 'idle' } };
              }
              probeReadCalls2 += 1;
              nowMs2 = 2500; // 跨过 hardDeadlineAt
              return {
                thread: {
                  id: 'th-cross-done',
                  status: 'idle',
                  turns: [
                    {
                      id: 'turn-cross-done-1',
                      status: 'completed',
                      items: [{ id: 'm-done', type: 'agentMessage', phase: 'final_answer', text: '探活已确认完成' }],
                    },
                  ],
                },
              };
            },
          },
          { threadId: 'th-cross-done' },
        ),
    });
    const outCrossDone = await adapterCrossDone.start(
      {
        runId: 'run-b204-cross-done',
        runsDir,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', prompt: '跨截止但已终态' },
      },
      makeCtx(),
    ).done;
    assert.equal(outCrossDone.status, 'completed');
    assert.equal(probeReadCalls2, 1, '已确认终态应直接复用当次探活结果，不再重复 RPC');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('22. P1-05 回归：thread/read 在途期间收到缺正文 turn/completed 复用当次终稿且零二次 RPC 失败，保留滞后 inProgress 不覆盖终态规则', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-p105-'));
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    // 22a) silentProbe 探活 thread/read 在途期间收到无正文 turn/completed，当次探活已带同轮完整终稿，第二次 thread/read 必抛错
    let nowMs1 = 1000;
    let started1 = false;
    let postStartReadCalls1 = 0;
    const adapterProbeRace = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => nowMs1,
      idleProbeMs: 10,
      maxSilentProbes: 3,
      maxRunMs: 100,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': () => {
              started1 = true;
              setTimeout(() => { nowMs1 = 1030; }, 5);
              return { turn: { id: 'turn-p105-1' } };
            },
            'thread/read': (_params, { emit }) => {
              if (!started1) return { thread: { id: 'th-p105-probe', status: 'idle' } };
              postStartReadCalls1 += 1;
              if (postStartReadCalls1 >= 2) {
                throw new Error('SECOND_THREAD_READ_MUST_NOT_BE_CALLED');
              }
              // 在途期间先到达缺少正文的 turn/completed 事件，然后本次探活返回已完成的完整终稿
              emit('turn/completed', {
                threadId: 'th-p105-probe',
                turnId: 'turn-p105-1',
                turn: { id: 'turn-p105-1', status: 'completed', items: [] },
              });
              return {
                thread: {
                  id: 'th-p105-probe',
                  status: 'idle',
                  turns: [
                    {
                      id: 'turn-p105-1',
                      status: 'completed',
                      items: [{ id: 'm-p105-1', type: 'agentMessage', phase: 'final_answer', text: '探活交叉到达的完整终稿' }],
                    },
                  ],
                },
              };
            },
          },
          { threadId: 'th-p105-probe' },
        ),
    });

    const out1 = await adapterProbeRace.start(
      {
        runId: 'run-p105-probe-race',
        runsDir,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', prompt: '探活与完成事件交叉' },
      },
      makeCtx(),
    ).done;
    assert.equal(out1.status, 'completed');
    assert.equal(postStartReadCalls1, 1, '复用 probeInfo 已取得终稿后不得触发第二次 thread/read');
    assert.equal(fs.readFileSync(out1.result.reportPath, 'utf8'), '探活交叉到达的完整终稿');

    // 22b) hardDeadlineAt 补读 thread/read 在途期间收到无正文 turn/completed，复用 recoveredInfo 终稿且第二次 thread/read 必抛错
    let nowMs2 = 2000;
    let started2 = false;
    let postStartReadCalls2 = 0;
    const adapterDeadlineRace = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => nowMs2,
      idleProbeMs: 500,
      maxSilentProbes: 3,
      maxRunMs: 15,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': () => {
              started2 = true;
              setTimeout(() => { nowMs2 = 2050; }, 5);
              return { turn: { id: 'turn-p105-2' } };
            },
            'thread/read': (_params, { emit }) => {
              if (!started2) return { thread: { id: 'th-p105-deadline', status: 'idle' } };
              postStartReadCalls2 += 1;
              if (postStartReadCalls2 >= 2) {
                throw new Error('SECOND_DEADLINE_THREAD_READ_MUST_NOT_BE_CALLED');
              }
              emit('turn/completed', {
                threadId: 'th-p105-deadline',
                turnId: 'turn-p105-2',
                turn: { id: 'turn-p105-2', status: 'completed', items: [] },
              });
              return {
                thread: {
                  id: 'th-p105-deadline',
                  status: 'idle',
                  turns: [
                    {
                      id: 'turn-p105-2',
                      status: 'completed',
                      items: [{ id: 'm-p105-2', type: 'agentMessage', phase: 'final_answer', text: '硬截止补读复用的完整终稿' }],
                    },
                  ],
                },
              };
            },
          },
          { threadId: 'th-p105-deadline' },
        ),
    });

    const out2 = await adapterDeadlineRace.start(
      {
        runId: 'run-p105-deadline-race',
        runsDir,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', prompt: '硬截止与完成事件交叉' },
      },
      makeCtx(),
    ).done;
    assert.equal(out2.status, 'completed');
    assert.equal(postStartReadCalls2, 1, '复用 recoveredInfo 已取得终稿后不得触发第二次 thread/read');
    assert.equal(fs.readFileSync(out2.result.reportPath, 'utf8'), '硬截止补读复用的完整终稿');

    // 22c) 滞后 inProgress 不得覆盖已确认终态：probeInfo 返回滞后 inProgress 而 turn/completed 已确认终态时，走补读拿到真实终稿
    let nowMs3 = 3000;
    let started3 = false;
    let postStartReadCalls3 = 0;
    const adapterLaggingProbe = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => nowMs3,
      idleProbeMs: 10,
      maxSilentProbes: 3,
      maxRunMs: 100,
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': () => {
              started3 = true;
              setTimeout(() => { nowMs3 = 3030; }, 5);
              return { turn: { id: 'turn-p105-3' } };
            },
            'thread/read': (_params, { emit }) => {
              if (!started3) return { thread: { id: 'th-p105-lag', status: 'idle' } };
              postStartReadCalls3 += 1;
              if (postStartReadCalls3 === 1) {
                emit('turn/completed', {
                  threadId: 'th-p105-lag',
                  turnId: 'turn-p105-3',
                  turn: { id: 'turn-p105-3', status: 'completed', items: [] },
                });
                // 当次探活快照滞后，仍为 inProgress -> 严禁覆盖已确认 completed，须继续补读
                return {
                  thread: {
                    id: 'th-p105-lag',
                    status: 'active',
                    turns: [{ id: 'turn-p105-3', status: 'inProgress', items: [] }],
                  },
                };
              }
              return {
                thread: {
                  id: 'th-p105-lag',
                  status: 'idle',
                  turns: [
                    {
                      id: 'turn-p105-3',
                      status: 'completed',
                      items: [{ id: 'm-p105-3', type: 'agentMessage', phase: 'final_answer', text: '补读确认后的终稿' }],
                    },
                  ],
                },
              };
            },
          },
          { threadId: 'th-p105-lag' },
        ),
    });

    const out3 = await adapterLaggingProbe.start(
      {
        runId: 'run-p105-lag-inprogress',
        runsDir,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', prompt: '滞后探活不覆盖终态' },
      },
      makeCtx(),
    ).done;
    assert.equal(out3.status, 'completed');
    assert.equal(postStartReadCalls3, 2);
    assert.equal(fs.readFileSync(out3.result.reportPath, 'utf8'), '补读确认后的终稿');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('23. P2-1：ephemeral 模式跳过 project/list 与 thread/name/set、透传 ephemeral:true、binding 落 ephemeral 且省略 codex:// 死链证据', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-ephemeral-'));
  const runsDir = path.join(tmpDir, 'runs');
  try {
    let connRef = null;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => {
        connRef = createCodexRpcMock(
          {
            'project/list': new Error('ephemeral 模式严禁调用 project/list'),
            'thread/name/set': new Error('ephemeral 模式严禁调用 thread/name/set'),
            'thread/start': (params) => {
              assert.equal(params.ephemeral, true);
              assert.equal('projectId' in params, false);
              return {
                ...VALID_V22_POLICY,
                thread: { id: 'th-ephemeral-001', cwd: tmpDir, ephemeral: true, projectId: 'should-ignore' },
              };
            },
            'turn/start': (_params, { emit }) => {
              queueMicrotask(() => {
                emit('item/completed', {
                  threadId: 'th-ephemeral-001',
                  turnId: 'turn-eph-1',
                  item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'PROBE_OK' },
                });
                emit('turn/completed', {
                  threadId: 'th-ephemeral-001',
                  turnId: 'turn-eph-1',
                  turn: { id: 'turn-eph-1', status: 'completed' },
                });
              });
              return { turn: { id: 'turn-eph-1' } };
            },
          },
          { threadId: 'th-ephemeral-001' },
        );
        return connRef;
      },
    });

    const ctx = makeCtx();
    const out = await adapter.start(
      {
        runId: 'run-eph-1',
        runsDir,
        ephemeral: true,
        project: { projectId: 'dev', root: tmpDir, desktopProjectId: 'desk-dev' },
        input: { purpose: 'research', title: '烟测标题', prompt: 'Reply PROBE_OK', ephemeral: true },
      },
      ctx,
    ).done;

    assert.equal(out.status, 'completed');
    assert.equal(out.binding.ephemeral, true);
    assert.equal(out.binding.threadId, 'th-ephemeral-001');
    assert.equal(out.binding.desktopProjectId, undefined);
    assert.equal(out.result.warnings, undefined);
    assert.equal(
      out.result.evidence.some((e) => e.kind === 'thread' || String(e.locator || '').startsWith('codex://')),
      false,
      'ephemeral 结算必须省略 codex:// 死链证据',
    );
    assert.equal(
      out.result.evidence.some((e) => e.kind === 'report'),
      true,
      'ephemeral 结算仍须保留 report.md 证据',
    );
    assert.equal(connRef.sentRequests.some((r) => r.method === 'project/list'), false);
    assert.equal(connRef.sentRequests.some((r) => r.method === 'thread/name/set'), false);
    const boundRecord = ctx.recorded.find((r) => r.type === 'bound');
    assert.equal(boundRecord.binding.ephemeral, true);
    assert.equal(connRef.closeCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('24. P2-1：archiveCodexThread 成功/失败脱敏/超时强制关连接与无头 serverRequest 拒答', async () => {
  // 24a) 成功路径 + initialize(experimentalApi:true) -> initialized -> thread/archive + 无头 serverRequest 自动拒绝 + finally close
  let notified = [];
  let approvalDecision = null;
  let connOk = null;
  const okRes = await archiveCodexThread('th-archive-ok-1', {
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connOk = createCodexRpcMock(
        {
          initialize: (params) => {
            assert.equal(params.capabilities?.experimentalApi, true);
            return {};
          },
          'thread/archive': async (params, { serverRequest }) => {
            assert.deepEqual(params, { threadId: 'th-archive-ok-1' });
            approvalDecision = await serverRequest('item/commandExecution/requestApproval', {});
            return {};
          },
        },
        { useDefaults: false },
      );
      connOk.notify = (m) => notified.push(m);
      return connOk;
    },
  });
  assert.deepEqual(okRes, { ok: true });
  assert.deepEqual(notified, ['initialized']);
  assert.equal(approvalDecision.error?.code, -32000);
  assert.match(approvalDecision.error?.message, /interaction_unavailable/);
  assert.equal(connOk.closeCalls, 1);

  // 24b) RPC 失败（含敏感 token）：返回 { ok: false, error } 脱敏文本，不抛异常，关闭连接
  let connErr = null;
  const errRes = await archiveCodexThread('th-archive-fail-1', {
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      const archiveErr = new Error('archive denied Bearer SECRET_TOKEN_12345678 sk-secretkey999999999999');
      archiveErr.rpcError = { code: -32600, message: archiveErr.message };
      connErr = createCodexRpcMock(
        {
          initialize: {},
          'thread/archive': archiveErr,
        },
        { useDefaults: false },
      );
      return connErr;
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.includes('SECRET_TOKEN_12345678'), false);
  assert.equal(errRes.error.includes('sk-secretkey999999999999'), false);
  assert.match(errRes.error, /\[REDACTED/);
  assert.equal(connErr.closeCalls, 1);

  // 24c) 超时路径：严守 timeoutMs 并在 finally 关闭连接；空 threadId 不起连接
  let connSlow = null;
  const timeoutRes = await archiveCodexThread('th-archive-timeout-1', {
    timeoutMs: 40,
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connSlow = createCodexRpcMock(
        {
          initialize: {},
          'thread/archive': () => new Promise(() => {}), // 永不返回
        },
        { useDefaults: false },
      );
      return connSlow;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /超时/);
  assert.equal(connSlow.closeCalls, 1);

  let spawnedEmpty = 0;
  const emptyRes = await archiveCodexThread('   ', {
    connect: () => {
      spawnedEmpty += 1;
      return createCodexRpcMock({}, { useDefaults: false });
    },
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(spawnedEmpty, 0);

  // 24d) createCodexGpt 实例暴露 archiveThread 方法并复用 connector
  let viaAdapterCalls = 0;
  const gptAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          initialize: {},
          'thread/archive': () => {
            viaAdapterCalls += 1;
            return {};
          },
        },
        { useDefaults: false },
      ),
  });
  assert.deepEqual(await gptAdapter.archiveThread('th-via-adapter'), { ok: true });
  assert.equal(viaAdapterCalls, 1);
});

test('25. 终审回归 P1-3 & P2-1：ephemeral 被服务端拒绝(ephemeral:false)阻断 turn/start 并诚实落 binding.ephemeral=false，临时模式异常文案不指引 Codex Desktop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-eph-reject-'));
  const runsDir = path.join(tmpDir, 'runs');
  try {
    // 25a) P1-3：spec.ephemeral=true 而服务端 thread/start 明确返回 ephemeral: false -> 阻断后续 RPC 与 turn/start，诚实落 failed/ephemeral_unsupported 与 binding.ephemeral=false
    let rejectConn = null;
    const rejectAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => {
        rejectConn = createCodexRpcMock(
          {
            initialize: {},
            'thread/start': (params) => {
              assert.equal(params.ephemeral, true);
              return {
                ...VALID_V22_POLICY,
                thread: { id: 'th-forced-persist-01', cwd: tmpDir, ephemeral: false, projectId: 'desk-proj-1' },
              };
            },
          },
          { useDefaults: false, onUnexpected: (method) => { throw new Error('ephemeral 被服务端拒绝后严禁继续调用 ' + method); } },
        );
        return rejectConn;
      },
    });
    const ctxReject = makeCtx();
    const rejectOut = await rejectAdapter.start(
      {
        runId: 'run-eph-rejected',
        runsDir,
        ephemeral: true,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', title: '临时降级拦截', prompt: '不得投递', ephemeral: true },
      },
      ctxReject,
    ).done;
    assert.equal(rejectOut.status, 'failed');
    assert.equal(rejectOut.reason, 'ephemeral_unsupported');
    assert.equal(rejectOut.binding.threadId, 'th-forced-persist-01');
    assert.equal(rejectOut.binding.ephemeral, false);
    assert.equal(rejectOut.binding.desktopProjectId, 'desk-proj-1');
    assert.match(rejectOut.message, /ephemeral=false|持久线程/);
    assert.equal(rejectConn.sentRequests.some((r) => r.method === 'turn/start'), false);
    assert.equal(rejectConn.sentRequests.some((r) => r.method === 'mcpServerStatus/list'), false);
    assert.equal(rejectConn.closeCalls, 1);

    // 25b) 对照：服务端省略 ephemeral 字段时不误杀，仍按临时模式完成
    const omitAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'project/list': new Error('unexpected rpc project/list'),
            'thread/name/set': new Error('unexpected rpc thread/name/set'),
          },
          { threadId: 'th-eph-omit', cwd: tmpDir, turnId: 'turn-omit-1', completeTurn: true, finalText: 'OMIT_OK' },
        ),
    });
    const omitOut = await omitAdapter.start(
      {
        runId: 'run-eph-omit',
        runsDir,
        ephemeral: true,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', title: '省略ephemeral放行', prompt: '测试', ephemeral: true },
      },
      makeCtx(),
    ).done;
    assert.equal(omitOut.status, 'completed');
    assert.equal(omitOut.binding.ephemeral, true);

    // 25c) P2-1：ephemeral 模式连接断开与静默超时均不再指引「请打开 Codex Desktop 核查」
    const dropEphAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 5_000,
      maxRunMs: 10_000,
      connect: () =>
        createCodexRpcMock(
          {
            'project/list': new Error('unexpected rpc project/list'),
            'thread/name/set': new Error('unexpected rpc thread/name/set'),
            'thread/start': { ...VALID_V22_POLICY, thread: { id: 'th-eph-drop', cwd: tmpDir, ephemeral: true } },
            'turn/start': (_params, { disconnect }) => {
              setTimeout(() => disconnect('eof'), 10);
              return { turn: { id: 'turn-eph-drop' } };
            },
          },
          { threadId: 'th-eph-drop', cwd: tmpDir },
        ),
    });
    const dropEphOut = await dropEphAdapter.start(
      {
        runId: 'run-eph-drop',
        runsDir,
        ephemeral: true,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', title: '临时断线文案', prompt: '测试', ephemeral: true },
      },
      makeCtx(),
    ).done;
    assert.equal(dropEphOut.status, 'unknown');
    assert.equal(dropEphOut.reason, 'connection_lost');
    assert.equal(dropEphOut.activityText.includes('请打开 Codex Desktop 核查'), false);
    assert.match(dropEphOut.activityText, /临时模式未持久化至 Codex Desktop，无持久现场可回看/);

    const timeoutEphAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 25,
      maxSilentProbes: 0,
      maxRunMs: 500,
      connect: () =>
        createCodexRpcMock(
          {
            'project/list': new Error('unexpected rpc project/list'),
            'thread/name/set': new Error('unexpected rpc thread/name/set'),
            'thread/start': { ...VALID_V22_POLICY, thread: { id: 'th-eph-to', cwd: tmpDir, ephemeral: true } },
          },
          { threadId: 'th-eph-to', cwd: tmpDir, turnId: 'turn-eph-to' },
        ),
    });
    const timeoutEphOut = await timeoutEphAdapter.start(
      {
        runId: 'run-eph-timeout',
        runsDir,
        ephemeral: true,
        project: { projectId: 'dev', root: tmpDir },
        input: { purpose: 'research', title: '临时超时文案', prompt: '测试', ephemeral: true },
      },
      makeCtx(),
    ).done;
    assert.equal(timeoutEphOut.status, 'unknown');
    assert.equal(timeoutEphOut.reason, 'turn_timeout');
    assert.equal(timeoutEphOut.activityText.includes('请打开 Codex Desktop 核查'), false);
    assert.match(timeoutEphOut.activityText, /临时模式未持久化至 Codex Desktop，无持久现场可回看/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('26. 终审回归 P1-4：archiveCodexThread 总预算严格封口与 close 失败/超时告警不静默吞掉', async () => {
  // 26a) 归档成功但 conn.close() 返回 { ok: false, exited: false } -> 返回 { ok: true, warning } 不静默吞掉
  const closeFailRes = await archiveCodexThread('th-arch-close-fail', {
    timeoutMs: 400,
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        { initialize: {}, 'thread/archive': {} },
        {
          useDefaults: false,
          close: async () => ({
            ok: false,
            exited: false,
            reason: 'process_exit_unverified',
            message: '终止 Codex app-server 进程后超时未获得真实 exit 证据（Bearer SECRET_CLOSE_999）。',
          }),
        },
      ),
  });
  assert.equal(closeFailRes.ok, true);
  assert.equal(typeof closeFailRes.warning, 'string');
  assert.match(closeFailRes.warning, /未获得真实 exit 证据/);
  assert.equal(closeFailRes.warning.includes('SECRET_CLOSE_999'), false, 'close warning 必须脱敏');

  // 26b) 归档成功但 conn.close() 挂死 -> 在剩余总预算内退出并返回 ok:true + warning
  const tStart1 = Date.now();
  const closeHangRes = await archiveCodexThread('th-arch-close-hang', {
    timeoutMs: 120,
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        { initialize: {}, 'thread/archive': {} },
        { useDefaults: false, close: () => new Promise(() => {}) },
      ),
  });
  const elapsed1 = Date.now() - tStart1;
  assert.equal(closeHangRes.ok, true);
  assert.match(closeHangRes.warning, /归档连接关闭超时/);
  assert.ok(elapsed1 < 600, `关闭挂死必须受总预算封口，实际耗时 ${elapsed1}ms`);

  // 26c) RPC 超时且 conn.close() 同步挂死 -> 预留关闭尾窗并严格在总预算内返回，绝不无限挂起
  const tStart2 = Date.now();
  let seenArchiveTimeoutMs = null;
  const bothHangRes = await archiveCodexThread('th-arch-both-hang', {
    timeoutMs: 120,
    resolveExe: () => 'fake-codex.exe',
    connect: () =>
      createCodexRpcMock(
        {
          initialize: {},
          'thread/archive': () => new Promise(() => {}),
        },
        {
          useDefaults: false,
          close: () => new Promise(() => {}),
          decorate: (c) => {
            const origReq = c.request.bind(c);
            c.request = (method, params, tMs) => {
              if (method === 'thread/archive') seenArchiveTimeoutMs = tMs;
              return origReq(method, params, tMs);
            };
          },
        },
      ),
  });
  const elapsed2 = Date.now() - tStart2;
  assert.equal(bothHangRes.ok, false);
  assert.match(bothHangRes.error, /超时/);
  assert.match(bothHangRes.warning, /归档连接关闭超时/);
  assert.ok(seenArchiveTimeoutMs !== null && seenArchiveTimeoutMs <= 90, `RPC 应为关闭预留尾窗，实际传入 ${seenArchiveTimeoutMs}ms`);
  assert.ok(elapsed2 < 600, `RPC 与关闭双挂死必须严格封口在总预算内，实际耗时 ${elapsed2}ms`);

  // 26d) 生产默认连接包装器（不注入 connect）不得覆盖 archiveCodexThread 传入的短 closeGraceMs/killWaitMs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-arch-wrap-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'app-server'),
      [
        "const rl = require('node:readline').createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
        '  if (m.method === "thread/archive") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
        '});',
        'setInterval(() => {}, 10000);',
      ].join('\n'),
      'utf8',
    );
    const prodAdapter = createCodexGpt({
      resolveExe: () => process.execPath,
      closeGraceMs: 5000,
      killWaitMs: 5000,
    });
    const tStart3 = Date.now();
    const prodRes = await prodAdapter.archiveThread('th-prod-wrapper', {
      cwd: tmpDir,
      timeoutMs: 600,
    });
    const elapsed3 = Date.now() - tStart3;
    assert.equal(prodRes.ok, true, `生产包装器归档应成功，实际：${JSON.stringify(prodRes)}`);
    assert.equal(prodRes.warning, undefined, `归档自定义短 closeGraceMs 生效时应在预算内干净退出，实际告警：${prodRes.warning}`);
    assert.ok(elapsed3 < 2000, `不得被适配器默认 5000ms closeGraceMs 覆盖，实际耗时 ${elapsed3}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('27. v2.4.4 sourceMode="changes" 端到端：零报告/零路径/零 evidence 泄露，产物异常在连接 Codex 前原地阻断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-changes-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const srcRunId = 'run-wt-src-27';
    const srcArchive = path.join(runsDir, srcRunId);
    const addedFile = path.join(srcArchive, 'added', 'src', 'helper.mjs');
    fs.mkdirSync(path.dirname(addedFile), { recursive: true });
    fs.writeFileSync(addedFile, 'export const v = 42;\n', 'utf8');
    const reportPath = path.join(srcArchive, 'report.md');
    fs.writeFileSync(reportPath, 'SECRET_GPT_BLIND_REPORT_TEXT', 'utf8');
    const diffPath = path.join(srcArchive, 'diff.patch');
    fs.writeFileSync(diffPath, '--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-old\n+new\n', 'utf8');
    const filesPath = path.join(srcArchive, 'files.json');
    fs.writeFileSync(
      filesPath,
      JSON.stringify({
        changed: ['src/a.mjs'],
        added: ['src/helper.mjs'],
        deleted: [],
        outOfScope: ['SECRET_OOS.txt'],
        addedFiles: [{ path: 'src/helper.mjs', frozenPath: addedFile, bytes: 21, truncated: false }],
      }),
      'utf8',
    );

    // 27a) 成功路径：仅注入冻结变更与新增摘录，绝不泄露报告/路径/worktree/title/outOfScope，结果也不拷贝来源 evidence
    let capturedPrompt = '';
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () =>
        createCodexRpcMock(
          {
            'turn/start': (params, { emit }) => {
              capturedPrompt = params.input?.[0]?.text || '';
              queueMicrotask(() => {
                emit('turn/completed', {
                  turnId: 't-blind-27',
                  turn: {
                    id: 't-blind-27',
                    status: 'completed',
                    items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: '独立盲审完成' }],
                  },
                });
              });
              return { turn: { id: 't-blind-27' } };
            },
          },
          { threadId: 'thr-blind-27' },
        ),
    });

    const out = await adapter.start(
      {
        runId: 'run-gpt-blind-ok',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'review', title: '盲审任务', prompt: '请独立审查冻结变更', sourceRunId: srcRunId, sourceMode: 'changes' },
        sourceRun: {
          runId: srcRunId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          status: 'completed',
          reason: 'completed',
          isolation: 'worktree',
          title: 'SECRET_SRC_TITLE',
          worktree: 'C:\\secret\\wt-27',
          result: {
            preview: 'SECRET_SRC_PREVIEW',
            reportPath,
            filesPath,
            diffPath,
            evidence: [{ id: 'ev-src', kind: 'after', label: 'SECRET_EV', locator: 'C:\\secret\\ev.png' }],
          },
        },
      },
      makeCtx(),
    ).done;

    assert.equal(out.status, 'completed');
    assert.ok(capturedPrompt.includes('+new'));
    assert.ok(capturedPrompt.includes('export const v = 42;'));
    for (const forbidden of [
      'SECRET_GPT_BLIND_REPORT_TEXT',
      'SECRET_SRC_TITLE',
      'SECRET_SRC_PREVIEW',
      'SECRET_OOS.txt',
      'C:\\secret\\wt-27',
      diffPath,
      filesPath,
      reportPath,
      addedFile,
    ]) {
      assert.equal(capturedPrompt.includes(forbidden), false, `GPT 盲审 Prompt 不得泄露 ${forbidden}`);
    }
    assert.equal(
      (out.result.evidence || []).some((e) => e.label === 'SECRET_EV' || e.locator === 'C:\\secret\\ev.png'),
      false,
      '盲审模式不得拷贝来源 evidence',
    );

    // 27b) 产物绕过（diffPath 指向同目录 report.md）-> 在连接 Codex 前直接 blocked，connect 零调用
    let connectCalls = 0;
    const blockedAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => {
        connectCalls += 1;
        throw new Error('前置阻断后不得连接 Codex');
      },
    });
    const blockedOut = await blockedAdapter.start(
      {
        runId: 'run-gpt-blind-blocked',
        runsDir,
        project: { projectId: 'dev', root: 'W:\\dev' },
        input: { purpose: 'review', title: '盲审拦截', prompt: '审查', sourceRunId: srcRunId, sourceMode: 'changes' },
        sourceRun: {
          runId: srcRunId,
          projectId: 'dev',
          projectRoot: 'W:\\dev',
          status: 'completed',
          reason: 'completed',
          isolation: 'worktree',
          result: { filesPath, diffPath: reportPath },
        },
      },
      makeCtx(),
    ).done;
    assert.equal(blockedOut.status, 'blocked');
    assert.equal(blockedOut.reason, 'source_artifacts_unavailable');
    assert.equal(connectCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('28. Batch 1（D3/D5 + P0-1/P0-2/P1-1）：显式 model/effort 透传、resume 严格顺序与回读 fail-closed、model/rerouted 缓冲/多次改道/防 startedBinding 覆盖与运行中卸载兜底', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-gpt-b1-'));
  try {
    await t.test('28a. thread/start 透传 model + allowProviderModelFallback:false + config.model_reasoning_effort；回读核验 includeTurns:false', async () => {
      let startParams = null;
      let readParams = null;
      let turnParams = null;
      const startAdapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/start': (params) => {
                startParams = params;
                return { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-b1-start', cwd: 'W:\\dev' } };
              },
              'thread/read': (params) => {
                readParams = params;
                return { thread: { id: 'thr-b1-start', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } };
              },
              'turn/start': (params, { emit }) => {
                turnParams = params;
                queueMicrotask(() => {
                  emit('item/completed', { turnId: 'trn-b1-1', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'ok-b1' } });
                  emit('turn/completed', { turnId: 'trn-b1-1', turn: { id: 'trn-b1-1', status: 'completed' } });
                });
                return { turn: { id: 'trn-b1-1' } };
              },
            },
            { threadId: 'thr-b1-start', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' },
          ),
      });
      const outStart = await startAdapter.start(
        {
          runId: 'run-b1-start',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '显式配置启动', prompt: 'hi' },
        },
        makeCtx(),
      ).done;
      assert.equal(outStart.status, 'completed');
      assert.equal(startParams.model, 'gpt-5.4');
      assert.equal(startParams.allowProviderModelFallback, false);
      assert.deepEqual(startParams.config, { model_reasoning_effort: 'xhigh' });
      assert.equal(readParams.includeTurns, false);
      assert.equal(turnParams.model, 'gpt-5.4');
      assert.equal(turnParams.effort, 'xhigh');
    });

    await t.test('28b. Batch 1 移除目录归属硬拦截：thread/resume 缺 cwd/projectRoot 不再阻断（仍拦截错配 threadId）', async () => {
      let settingsCalled = false;
      const okResumeAdapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: {},
              'thread/resume': { thread: { id: 'thr-b1-no-dir' } },
              'thread/settings/update': () => { settingsCalled = true; return {}; },
              'thread/read': { thread: { id: 'thr-b1-no-dir', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'high' } },
              'turn/start': (_p, { emit }) => {
                queueMicrotask(() => {
                  emit('turn/completed', { turnId: 't-nodir', turn: { id: 't-nodir', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'ok' }] } });
                });
                return { turn: { id: 't-nodir' } };
              },
            },
            { useDefaults: false },
          ),
      });
      const rOut = await okResumeAdapter.start(
        {
          runId: 'run-b1-no-dir-ok',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'high' },
          input: { purpose: 'review', title: '缺目录不再硬拦截', prompt: 'hi', threadId: 'thr-b1-no-dir' },
        },
        makeCtx(),
      ).done;
      assert.equal(rOut.status, 'completed');
      assert.equal(settingsCalled, true);
    });

    await t.test('28c. P0-2 resume 正常顺序：assertCurrent 严格先于 thread/settings/update（移除 verifyMcpIsolation），仅 patch 差异字段', async () => {
      const resumeOrder = [];
      let settingsParams = null;
      const okResumeAdapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: () => { resumeOrder.push('initialize'); return {}; },
              'thread/resume': () => {
                resumeOrder.push('thread/resume');
                return { model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-b1-res', cwd: 'W:\\dev' } };
              },
              'thread/settings/update': (params) => { resumeOrder.push('thread/settings/update'); settingsParams = params; return {}; },
              'thread/read': (params) => {
                resumeOrder.push('thread/read');
                assert.equal(params.includeTurns, true, '沙龙持久线程回读必须 includeTurns:true');
                return { thread: { id: 'thr-b1-res', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh', turns: [{ id: 'prev-t1', status: 'completed' }] } };
              },
              'turn/start': (_params, { emit }) => {
                resumeOrder.push('turn/start');
                queueMicrotask(() => {
                  emit('item/completed', { turnId: 'trn-b1-2', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'resumed' } });
                  emit('turn/completed', { turnId: 'trn-b1-2', turn: { id: 'trn-b1-2', status: 'completed' } });
                });
                return { turn: { id: 'trn-b1-2' } };
              },
            },
            { useDefaults: false },
          ),
      });
      const baseCtx = makeCtx();
      const orderCtx = {
        ...baseCtx,
        assertCurrent() {
          resumeOrder.push('assertCurrent');
        },
      };
      const okResOut = await okResumeAdapter.start(
        {
          runId: 'run-b1-res-ok',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          expectedLastTurnId: 'prev-t1',
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '顺序校验', prompt: 'hi', threadId: 'thr-b1-res' },
        },
        orderCtx,
      ).done;
      assert.equal(okResOut.status, 'completed');
      assert.deepEqual(settingsParams, { threadId: 'thr-b1-res', effort: 'xhigh' });
      const assertIdx = resumeOrder.indexOf('assertCurrent');
      const updateIdx = resumeOrder.indexOf('thread/settings/update');
      assert.ok(assertIdx > 0 && updateIdx > assertIdx, `调用顺序异常：${resumeOrder.join(' -> ')}`);
    });

    await t.test('28d. Batch 1 移除回读 config_mismatch 硬阻断：-32601 与模型失配均继续执行并诚实披露 requested/observed', async () => {
      const err32601 = new Error('Method not found');
      err32601.rpcError = { code: -32601, message: 'Method not found' };
      const read32601Adapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/read': err32601,
            },
            { threadId: 'thr-b1-32601', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh', completeTurn: true, finalText: 'ok-32601' },
          ),
      });
      const out32601 = await read32601Adapter.start(
        {
          runId: 'run-b1-32601',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '回读不支持', prompt: 'hi' },
        },
        makeCtx(),
      ).done;
      assert.equal(out32601.status, 'completed');
      assert.equal(out32601.binding.requested.model, 'gpt-5.4');

      const mismatchAdapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/read': { thread: { id: 'thr-b1-mm', status: 'idle', model: 'gpt-5.3' } },
            },
            { threadId: 'thr-b1-mm', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh', completeTurn: true, finalText: 'ok-mm' },
          ),
      });
      const outMismatch = await mismatchAdapter.start(
        {
          runId: 'run-b1-mm',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '回读失配', prompt: 'hi' },
        },
        makeCtx(),
      ).done;
      assert.equal(outMismatch.status, 'completed');
      assert.equal(outMismatch.binding.requested.model, 'gpt-5.4');
      assert.equal(outMismatch.binding.observed.model, 'gpt-5.3');
    });

    await t.test('28e. D5 + P0-1 + P1-1：model/rerouted 缓冲、多次改道、不拿 fromModel 冒充与超时绝不被 startedBinding 覆盖', async () => {
      const rerouteCtx = makeCtx();
      const rerouteAdapter = createCodexGpt({
        resolveExe: () => 'fake-codex.exe',
        idleProbeMs: 50,
        maxSilentProbes: 0,
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (_params, { emit }) => {
                // 1) 在 responseTurnId 返回前先发一次改道（需缓冲并回放）+ 无关 turnId 忽略
                emit('model/rerouted', { threadId: 'thr-b1-rr', turnId: 'other-turn', fromModel: 'gpt-5.4', toModel: 'wrong-turn-model' });
                emit('model/rerouted', { threadId: 'thr-b1-rr', turnId: 'trn-b1-rr', fromModel: 'gpt-5.4', toModel: 'gpt-5-mini' });
                setTimeout(() => {
                  // 2) 第二次改道无有效 toModel → 不拿 fromModel 冒充，保留 gpt-5-mini 与 reasoningEffort:null
                  emit('model/rerouted', { threadId: 'thr-b1-rr', turnId: 'trn-b1-rr', fromModel: 'gpt-5.4', toModel: '   ' });
                  emit('model/rerouted', { threadId: 'thr-b1-rr', turnId: 'trn-b1-rr', fromModel: 'gpt-5.4', toModel: 'gpt-5-nano' });
                }, 10);
                return { turn: { id: 'trn-b1-rr' } };
              },
            },
            { threadId: 'thr-b1-rr', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' },
          ),
      });
      const rerouteOut = await rerouteAdapter.start(
        {
          runId: 'run-b1-rr',
          runsDir: path.join(tmpDir, 'runs'),
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '改道抗超时覆盖', prompt: 'hi' },
        },
        rerouteCtx,
      ).done;
      assert.equal(rerouteOut.status, 'unknown');
      assert.equal(rerouteOut.reason, 'turn_timeout');
      assert.equal(rerouteOut.binding.model, 'gpt-5-nano', 'P0-1：超时终态严禁被旧 startedBinding 覆盖');
      assert.equal(rerouteOut.binding.reasoningEffort, null);
      assert.deepEqual(rerouteOut.result.warnings, ['model_rerouted']);
      const liveBoundReroutes = rerouteCtx.recorded.filter((e) => e.type === 'bound' && Array.isArray(e.warnings) && e.warnings.includes('model_rerouted'));
      assert.equal(liveBoundReroutes.length, 3);
      assert.equal(liveBoundReroutes[0].binding.model, 'gpt-5-mini');
      assert.equal(liveBoundReroutes[1].binding.model, 'gpt-5-mini');
      assert.equal(liveBoundReroutes[2].binding.model, 'gpt-5-nano');
    });

    await t.test('28f. 运行中卸载兜底：未投递前 CODEX_UNAVAILABLE -> failed / codex_unavailable', async () => {
      const missingExeAdapter = createCodexGpt({
        resolveExe: async () => {
          const err = new Error('codex missing');
          err.code = 'CODEX_UNAVAILABLE';
          throw err;
        },
      });
      const missingOut = await missingExeAdapter.start(
        {
          runId: 'run-b1-missing-exe',
          project: { projectId: 'dev', root: 'W:\\dev' },
          input: { purpose: 'review', title: '运行中卸载', prompt: 'hi' },
        },
        makeCtx(),
      ).done;
      assert.equal(missingOut.status, 'failed');
      assert.equal(missingOut.reason, 'codex_unavailable');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('29. Batch 1 盲审回归：相对目录拒写、三态 model/effort、沙龙 -32601 优先级、严格改道校验与异常结算保留改道', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-b1-audit-'));
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const makeAuditCtx = () => {
    const recorded = [];
    return {
      recorded,
      progress() {},
      assertCurrent() {},
      async record(ev) { recorded.push(ev); },
      async beforeSend() {},
    };
  };
  const applyBindingPatch = (prev, patch) => {
    const next = { ...prev };
    for (const [k, v] of Object.entries(patch || {})) {
      if (v !== undefined) next[k] = v;
    }
    return next;
  };
  const completeTurnDelayed = (turnId) => (_params, { emit }) => {
    setTimeout(() => {
      emit('turn/completed', {
        turnId,
        turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'ok' }] },
      });
    }, 5);
    return { turn: { id: turnId } };
  };

  try {
    await t.test('29a. Batch 1 移除目录归属硬拦截：thread/resume 各类 cwd/projectRoot 形态均不阻断 thread/settings/update', async () => {
      let settingsCalled = false;
      const adapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: {},
              'thread/resume': { cwd: '.', thread: { id: 'thr-rel' } },
              'thread/settings/update': () => { settingsCalled = true; return {}; },
              'thread/read': { thread: { id: 'thr-rel', status: 'idle', model: 'gpt-5.4' } },
              'turn/start': completeTurnDelayed('t-rel'),
            },
            { useDefaults: false },
          ),
      });
      const out = await adapter.start(
        {
          runId: 'run-p105-rel',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: null },
          input: { purpose: 'review', threadId: 'thr-rel', title: '目录不再硬拦截', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(out.status, 'completed');
      assert.equal(settingsCalled, true);
    });

    await t.test('29b. P1-03：三态 model/effort 单设、省略强度与缺失模型回读清除旧绑定', async (st) => {
      await st.test('29b-1. 模型单设（A/high → B，仅 patch model）且回读 reasoningEffort:null 显式清除旧强度', async () => {
        let modelOnlyPatch = null;
        const modelOnlyAdapter = createCodexGpt({
          resolveExe: async () => 'fake-codex.exe',
          connect: () =>
            createCodexRpcMock(
              {
                'thread/resume': { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-only', cwd: 'W:\\dev' } },
                'thread/settings/update': (params) => { modelOnlyPatch = params; return {}; },
                'thread/read': { thread: { id: 'thr-m-only', status: 'idle', model: 'gpt-5.5', reasoningEffort: null } },
                'turn/start': completeTurnDelayed('t-m-only'),
              },
              { threadId: 'thr-m-only' },
            ),
        });
        const modelOnlyCtx = makeAuditCtx();
        const modelOnlyOut = await modelOnlyAdapter.start(
          {
            runId: 'run-p103-m-only',
            runsDir,
            project: { projectId: 'dev', root: 'W:\\dev' },
            executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
            input: { purpose: 'review', threadId: 'thr-m-only', title: '模型单设清强度', prompt: 'hi' },
          },
          modelOnlyCtx,
        ).done;
        assert.deepEqual(modelOnlyPatch, { threadId: 'thr-m-only', model: 'gpt-5.5' });
        assert.equal(modelOnlyOut.status, 'completed');
        assert.equal(modelOnlyOut.binding.model, 'gpt-5.5');
        assert.equal(Object.hasOwn(modelOnlyOut.binding, 'reasoningEffort'), true);
        assert.equal(modelOnlyOut.binding.reasoningEffort, null);
        const mergedAfterModelOnly = applyBindingPatch(
          modelOnlyCtx.recorded.find((e) => e.type === 'bound').binding,
          modelOnlyOut.binding,
        );
        assert.equal(mergedAfterModelOnly.reasoningEffort, null, '旧 high 必须被显式 null 清除');
      });

      await st.test('29b-2. effort 单设（A/high → effort=low，仅 patch effort）', async () => {
        let effortOnlyPatch = null;
        const effortOnlyAdapter = createCodexGpt({
          resolveExe: async () => 'fake-codex.exe',
          connect: () =>
            createCodexRpcMock(
              {
                'thread/resume': { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-e-only', cwd: 'W:\\dev' } },
                'thread/settings/update': (params) => { effortOnlyPatch = params; return {}; },
                'thread/read': { thread: { id: 'thr-e-only', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'low' } },
                'turn/start': completeTurnDelayed('t-e-only'),
              },
              { threadId: 'thr-e-only' },
            ),
        });
        const effortOnlyOut = await effortOnlyAdapter.start(
          {
            runId: 'run-p103-e-only',
            runsDir,
            project: { projectId: 'dev', root: 'W:\\dev' },
            executionProfile: { adapter: 'codex-gpt', model: null, thoughtLevel: 'low' },
            input: { purpose: 'review', threadId: 'thr-e-only', title: 'effort 单设', prompt: 'hi' },
          },
          makeAuditCtx(),
        ).done;
        assert.deepEqual(effortOnlyPatch, { threadId: 'thr-e-only', effort: 'low' });
        assert.equal(effortOnlyOut.status, 'completed');
        assert.equal(effortOnlyOut.binding.model, 'gpt-5.4');
        assert.equal(effortOnlyOut.binding.reasoningEffort, 'low');
      });

      await st.test('29b-3. 模型变更且最终回读省略 reasoningEffort 字段时同样清除旧强度', async () => {
        const modelChangeOmitAdapter = createCodexGpt({
          resolveExe: async () => 'fake-codex.exe',
          connect: () =>
            createCodexRpcMock(
              {
                'thread/resume': { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-omit', cwd: 'W:\\dev' } },
                'thread/settings/update': {},
                'thread/read': { thread: { id: 'thr-m-omit', status: 'idle', model: 'gpt-5.5' } },
                'turn/start': completeTurnDelayed('t-m-omit'),
              },
              { threadId: 'thr-m-omit' },
            ),
        });
        const modelChangeOmitOut = await modelChangeOmitAdapter.start(
          {
            runId: 'run-p103-m-omit',
            runsDir,
            project: { projectId: 'dev', root: 'W:\\dev' },
            executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
            input: { purpose: 'review', threadId: 'thr-m-omit', title: '模型变更省强度', prompt: 'hi' },
          },
          makeAuditCtx(),
        ).done;
        assert.equal(modelChangeOmitOut.status, 'completed');
        assert.equal(modelChangeOmitOut.binding.model, 'gpt-5.5');
        assert.equal(Object.hasOwn(modelChangeOmitOut.binding, 'reasoningEffort'), true);
        assert.equal(modelChangeOmitOut.binding.reasoningEffort, null);
      });

      await st.test('29b-4. 显式模型回读缺失 -> 不触发 config_mismatch 硬阻断，保留真实回读与 requested', async () => {
        const missingModelCtx = makeAuditCtx();
        const missingModelAdapter = createCodexGpt({
          resolveExe: async () => 'fake-codex.exe',
          connect: () =>
            createCodexRpcMock(
              {
                initialize: {},
                'thread/resume': { model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-miss', cwd: 'W:\\dev' } },
                'thread/settings/update': {},
                'thread/read': { thread: { id: 'thr-m-miss', status: 'idle' } },
                'turn/start': completeTurnDelayed('t-m-miss'),
              },
              { useDefaults: false },
            ),
        });
        const missingModelOut = await missingModelAdapter.start(
          {
            runId: 'run-p103-m-miss',
            runsDir,
            project: { projectId: 'dev', root: 'W:\\dev' },
            executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
            input: { purpose: 'review', threadId: 'thr-m-miss', title: '显式模型缺失', prompt: 'hi' },
          },
          missingModelCtx,
        ).done;
        assert.equal(missingModelOut.status, 'completed');
        assert.equal(missingModelOut.binding.requested.model, 'gpt-5.5');
        assert.equal(missingModelOut.binding.reasoningEffort, null);
      });

      await st.test('29b-5. 恢复时模型未知但带旧 high 强度 -> 更新为模型 B 且回读省略强度必须清除旧 high', async () => {
        const unknownPrevModelCtx = makeAuditCtx();
        const unknownPrevModelAdapter = createCodexGpt({
          resolveExe: async () => 'fake-codex.exe',
          connect: () =>
            createCodexRpcMock(
              {
                'thread/resume': { ...VALID_V22_POLICY, reasoningEffort: 'high', thread: { id: 'thr-unk-m', cwd: 'W:\\dev' } },
                'thread/settings/update': {},
                'thread/read': { thread: { id: 'thr-unk-m', status: 'idle', model: 'gpt-5.5' } },
                'turn/start': completeTurnDelayed('turn-unk-m'),
              },
              { threadId: 'thr-unk-m' },
            ),
        });
        const unknownPrevModelOut = await unknownPrevModelAdapter.start(
          {
            runId: 'run-p103-unk-prev',
            runsDir,
            project: { projectId: 'dev', root: 'W:\\dev' },
            executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
            input: { purpose: 'review', threadId: 'thr-unk-m', title: '未知旧模型切新模型清旧强度', prompt: 'hi' },
          },
          unknownPrevModelCtx,
        ).done;
        assert.equal(unknownPrevModelOut.status, 'completed');
        assert.equal(unknownPrevModelOut.binding.model, 'gpt-5.5');
        assert.equal(Object.hasOwn(unknownPrevModelOut.binding, 'reasoningEffort'), true);
        assert.equal(unknownPrevModelOut.binding.reasoningEffort, null);
        const mergedAfterUnknownPrev = applyBindingPatch(
          unknownPrevModelCtx.recorded.find((e) => e.type === 'bound').binding,
          unknownPrevModelOut.binding,
        );
        assert.equal(mergedAfterUnknownPrev.reasoningEffort, null, '未知旧模型切换新模型且回读省略强度时必须清除旧 high');
      });
    });

    await t.test('29c. P1-04 & P2-05：沙龙显式配置最终回读 -32601 优先级、外部活动保留与缺失 thread.id 阻断', async () => {
      let readCount32601 = 0;
      const salon32601Adapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: {},
              'mcpServerStatus/list': { data: [] },
              'thread/read': () => {
                readCount32601 += 1;
                if (readCount32601 === 1) {
                  return { thread: { id: 'thr-sal-32601', status: 'idle', cwd: 'W:\\dev', turns: [{ id: 'prev-1', status: 'completed' }] } };
                }
                const err = new Error('Method not found');
                err.rpcError = { code: -32601, message: 'Method not found' };
                throw err;
              },
              'thread/resume': { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-sal-32601', cwd: 'W:\\dev' } },
            },
            { useDefaults: false },
          ),
      });
      const salon32601Out = await salon32601Adapter.start(
        {
          runId: 'run-p104-32601',
          runsDir,
          expectedLastTurnId: 'prev-1',
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', threadId: 'thr-sal-32601', title: '沙龙回读 -32601', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(salon32601Out.status, 'blocked');
      assert.equal(salon32601Out.reason, 'external_thread_activity');

      let readCountExt = 0;
      const salonExtAdapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              initialize: {},
              'mcpServerStatus/list': { data: [] },
              'thread/read': () => {
                readCountExt += 1;
                return {
                  thread: {
                    id: 'thr-sal-ext',
                    status: 'idle',
                    cwd: 'W:\\dev',
                    model: 'gpt-5.4',
                    reasoningEffort: 'xhigh',
                    turns: readCountExt === 1
                      ? [{ id: 'prev-1', status: 'completed' }]
                      : [{ id: 'prev-1', status: 'completed' }, { id: 'ext-2', status: 'completed' }],
                  },
                };
              },
              'thread/resume': { ...VALID_V22_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-sal-ext', cwd: 'W:\\dev' } },
            },
            { useDefaults: false },
          ),
      });
      const salonExtOut = await salonExtAdapter.start(
        {
          runId: 'run-p104-ext',
          runsDir,
          expectedLastTurnId: 'prev-1',
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', threadId: 'thr-sal-ext', title: '沙龙外部活动保留', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(salonExtOut.status, 'blocked');
      assert.equal(salonExtOut.reason, 'external_thread_activity');
      assert.equal(salonExtOut.preStartBlocked, true);

      const missingIdReadAdapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'thread/read': { thread: { status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } },
              'turn/start': new Error('缺失 thread.id 不得调用 turn/start'),
            },
            { threadId: 'thr-p205', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' },
          ),
      });
      const missingIdReadOut = await missingIdReadAdapter.start(
        {
          runId: 'run-p205',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '配置回读缺 threadId', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(missingIdReadOut.status, 'unknown');
      assert.equal(missingIdReadOut.reason, 'thread_mismatch');
    });

    await t.test('29d. P1-02：发送前通知与缺失/空串/null/错误 threadId、缺失/空白 turnId 改道一律拦截且不刷新活跃时间', async () => {
      const strictCtx = makeAuditCtx();
      let fakeNow = 10_000;
      let probeReadAt = null;
      const strictTimers = [];
      const strictAdapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        clock: () => fakeNow,
        idleProbeMs: 60,
        maxSilentProbes: 0,
        maxRunMs: 500,
        connect: () =>
          createCodexRpcMock(
            {
              'thread/name/set': (_params, { emit }) => {
                // 发送 turn/start 之前即使携带精确 threadId/turnId 也必须拦截
                emit('model/rerouted', { threadId: 'thr-p102', turnId: 'trn-p102', toModel: 'pre-send-bad' });
                return {};
              },
              'thread/read': (params) => {
                if (params?.includeTurns) {
                  probeReadAt = fakeNow;
                }
                return { thread: { id: 'thr-p102', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } };
              },
              'turn/start': (_params, { emit }) => {
                strictTimers.push(setTimeout(() => {
                  fakeNow = 10_050;
                  emit('model/rerouted', { turnId: 'trn-p102', toModel: 'missing-thread' });
                  emit('model/rerouted', { threadId: '', turnId: 'trn-p102', toModel: 'empty-thread' });
                  emit('model/rerouted', { threadId: null, turnId: 'trn-p102', toModel: 'null-thread' });
                  emit('model/rerouted', { threadId: 'other-thread', turnId: 'trn-p102', toModel: 'wrong-thread' });
                  emit('model/rerouted', { threadId: 'thr-p102', toModel: 'missing-turn' });
                  emit('model/rerouted', { threadId: 'thr-p102', turnId: '   ', toModel: 'blank-turn' });
                }, 5));
                // 推进至 10_065（相对发送 65ms >= 60ms，但相对非法改道仅 15ms < 60ms）
                strictTimers.push(setTimeout(() => {
                  fakeNow = 10_065;
                }, 25));
                return { turn: { id: 'trn-p102' } };
              },
            },
            { threadId: 'thr-p102', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' },
          ),
      });
      const strictOut = await strictAdapter.start(
        {
          runId: 'run-p102',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '严格改道拦截', prompt: 'hi' },
        },
        strictCtx,
      ).done;
      for (const timer of strictTimers) clearTimeout(timer);
      assert.equal(strictOut.status, 'unknown');
      assert.equal(strictOut.reason, 'turn_timeout');
      assert.equal(probeReadAt, 10_065, '非法改道通知严禁刷新 lastActivityAt');
      assert.equal(strictOut.binding.model, 'gpt-5.4');
      assert.equal(strictOut.binding.reasoningEffort, 'xhigh');
      assert.equal(strictOut.result?.warnings, undefined);
      assert.equal(
        strictCtx.recorded.some((e) => Array.isArray(e.warnings) && e.warnings.includes('model_rerouted')),
        false,
        '非法或发送前 model/rerouted 不得写入告警',
      );
    });

    await t.test('29e. 断连（connection_lost）与 report 落盘失败（report_write_failed）均保留已改道模型、reasoningEffort:null 与告警', async () => {
      let triggerClose = null;
      const discAdapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        idleProbeMs: 200,
        maxSilentProbes: 0,
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (_params, { emit }) => {
                setTimeout(() => {
                  emit('model/rerouted', { threadId: 'thr-disc-rr', turnId: 'trn-disc-rr', toModel: 'gpt-5-mini' });
                  triggerClose?.();
                }, 10);
                return { turn: { id: 'trn-disc-rr' } };
              },
            },
            {
              threadId: 'thr-disc-rr',
              cwd: 'W:\\dev',
              model: 'gpt-5.4',
              reasoningEffort: 'xhigh',
              decorate: (c) => {
                const origOnClose = c.onClose.bind(c);
                c.onClose = (cb) => {
                  triggerClose = cb;
                  return origOnClose(cb);
                };
              },
            },
          ),
      });
      const discOut = await discAdapter.start(
        {
          runId: 'run-disc-rr',
          runsDir,
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '断连保改道', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(discOut.status, 'unknown');
      assert.equal(discOut.reason, 'connection_lost');
      assert.equal(discOut.binding.model, 'gpt-5-mini');
      assert.equal(discOut.binding.reasoningEffort, null);
      assert.deepEqual(discOut.result.warnings, ['model_rerouted']);

      const badRunsFile = path.join(tmpDir, 'runs-is-a-file');
      fs.writeFileSync(badRunsFile, 'not a dir', 'utf8');
      const writeErrAdapter = createCodexGpt({
        resolveExe: async () => 'fake-codex.exe',
        connect: () =>
          createCodexRpcMock(
            {
              'turn/start': (_params, { emit }) => {
                emit('model/rerouted', { threadId: 'thr-werr-rr', turnId: 'trn-werr-rr', toModel: 'gpt-5-nano' });
                setTimeout(() => {
                  emit('turn/completed', {
                    turnId: 'trn-werr-rr',
                    turn: { id: 'trn-werr-rr', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'final' }] },
                  });
                }, 10);
                return { turn: { id: 'trn-werr-rr' } };
              },
            },
            { threadId: 'thr-werr-rr', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' },
          ),
      });
      const writeErrOut = await writeErrAdapter.start(
        {
          runId: 'run-werr-rr',
          runsDir: badRunsFile,
          project: { projectId: 'dev', root: 'W:\\dev' },
          executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
          input: { purpose: 'review', title: '异常结算保改道', prompt: 'hi' },
        },
        makeAuditCtx(),
      ).done;
      assert.equal(writeErrOut.status, 'unknown');
      assert.equal(writeErrOut.reason, 'report_write_failed');
      assert.equal(writeErrOut.binding.model, 'gpt-5-nano');
      assert.equal(writeErrOut.binding.reasoningEffort, null);
      assert.deepEqual(writeErrOut.result.warnings, ['model_rerouted']);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('回归 Batch A #6：非空 title 正常调用 thread/name/set 无告警；缺 title 跳过 RPC 记 thread_title_missing；真实 RPC 失败仍记 thread_name_set_failed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-codex-title-'));
  const runsDir = path.join(tmpDir, 'runs');
  try {
    // 1) 非空 title -> 发送 { threadId, name } 且无告警
    let seenNameParams = null;
    const okAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock(
        {
          'thread/name/set': (params) => {
            seenNameParams = params;
            return {};
          },
        },
        { threadId: 'thr-title-ok', turnId: 'trn-1', completeTurn: true, finalText: 'done' },
      ),
    });
    const okOut = await okAdapter.start({
      runId: 'run-title-ok',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', title: '  修复标题透传 · 架构专家  ', prompt: 'hi' },
    }, makeCtx()).done;
    assert.equal(okOut.status, 'completed');
    assert.deepEqual(seenNameParams, { threadId: 'thr-title-ok', name: '修复标题透传 · 架构专家' });
    assert.equal(okOut.result.warnings, undefined);

    // 2) 缺 title / 纯空白 title -> 不发 thread/name/set，诚实记 thread_title_missing
    let nameSetCalled = false;
    const missAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock(
        {
          'thread/name/set': () => {
            nameSetCalled = true;
            return {};
          },
        },
        { threadId: 'thr-title-miss', turnId: 'trn-2', completeTurn: true, finalText: 'done' },
      ),
    });
    const missCtx = makeCtx();
    const missOut = await missAdapter.start({
      runId: 'run-title-miss',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', title: '   ', prompt: 'hi' },
    }, missCtx).done;
    assert.equal(missOut.status, 'completed');
    assert.equal(nameSetCalled, false);
    assert.deepEqual(missOut.result.warnings, ['thread_title_missing']);
    assert.ok(missCtx.progresses.some((p) => p.kind === 'notice' && String(p.message).includes('thread_title_missing')));

    // 3) 有 title 但 RPC 真实失败 -> 严格保留 thread_name_set_failed
    const failAdapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock(
        { 'thread/name/set': new Error('rpc_denied') },
        { threadId: 'thr-title-fail', turnId: 'trn-3', completeTurn: true, finalText: 'done' },
      ),
    });
    const failCtx = makeCtx();
    const failOut = await failAdapter.start({
      runId: 'run-title-fail',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      input: { purpose: 'research', title: '有效标题', prompt: 'hi' },
    }, failCtx).done;
    assert.equal(failOut.status, 'completed');
    assert.deepEqual(failOut.result.warnings, ['thread_name_set_failed']);
    assert.ok(failCtx.progresses.some((p) => p.kind === 'notice' && String(p.message).includes('thread/name/set')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
