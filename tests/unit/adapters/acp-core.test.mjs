// 公共 ACP 核心传输、会话握手与无头权限控制单测（零真实 child_process）。
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { initializeAcpSession } from '../../../src/adapters/acp-session.mjs';
import {
  MAX_TOOL_EVENTS,
  attachAcpLineReader,
  createAcpLineHandler,
  createAcpTransport,
  snapshotToolEvents,
} from '../../../src/adapters/acp-transport.mjs';
import { approveInlinePeerAskPermission, hasValidInlinePeerMcpServer } from '../../../src/adapters/agy-acp.mjs';
import { delay } from '../../support/env.mjs';

test('1. acp-transport：乱序回包、RPC 超时丢弃迟到响应、背压追踪、断连清理与权限取消', async () => {
  const sent = [];
  let forceBackpressure = false;
  const fakeStdin = {
    destroyed: false,
    writable: true,
    writableEnded: false,
    write(chunk, cb) {
      sent.push(JSON.parse(chunk));
      if (typeof cb === 'function') queueMicrotask(() => cb(null));
      return !forceBackpressure;
    },
  };
  const transport = createAcpTransport({
    getStdin: () => fakeStdin,
    rpcTimeoutMs: 60,
    label: 'test-acp',
  });

  forceBackpressure = true;
  const req1 = transport.startRpc('alpha', { n: 1 }, 500);
  assert.equal(req1.sent, true);
  assert.equal(req1.backpressured, true);
  assert.equal(transport.getBackpressureCount(), 1);
  forceBackpressure = false;
  const req2 = transport.startRpc('beta', { n: 2 }, 500);
  assert.equal(req2.backpressured, false);
  await Promise.all([req1.writePromise, req2.writePromise]);

  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: sent[1].id, result: { v: 'second' } }), true);
  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: sent[0].id, result: { v: 'first' } }), true);
  assert.deepEqual(await req1.promise, { v: 'first' });
  assert.deepEqual(await req2.promise, { v: 'second' });

  const timedReq = transport.rpc('slow', {}, 25);
  const slowId = sent.at(-1).id;
  await assert.rejects(timedReq, (err) => err.code === 'ETIMEDOUT');
  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: slowId, result: { late: true } }), false);

  const pendingA = transport.rpc('hangA', {}, 5_000);
  const pendingB = transport.rpc('hangB', {}, 5_000);
  assert.equal(transport.getPendingCount(), 2);
  transport.rejectAllPending(new Error('pipe closed'));
  assert.equal(transport.getPendingCount(), 0);
  await assert.rejects(pendingA, /pipe closed/);
  await assert.rejects(pendingB, /pipe closed/);

  const agentTextChunks = [];
  const toolEvents = [];
  const toolById = new Map();
  const warnings = [];
  const finalized = [];
  const state = { sessionId: 'sess-t1', settled: false, stopRequested: false, finalizePromise: null, afterToolIndex: null };
  const handleLine = createAcpLineHandler({
    state,
    rpcChannel: transport,
    agentTextChunks,
    toolEvents,
    toolById,
    reportProgress() {},
    addWarning: (w) => warnings.push(w),
    markPromptFinished() {},
    triggerFinalize: (args) => finalized.push(args),
  });

  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-t1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } },
  }));
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ignored' } } },
  }));
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-t1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } },
  }));
  for (let i = 0; i < 70; i += 1) {
    handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-t1', update: { sessionUpdate: 'tool_call', toolCallId: `tc-${i}`, title: `t-${i}`, status: 'completed' } },
    }));
  }
  assert.equal(agentTextChunks.join(''), 'hello world');
  assert.equal(snapshotToolEvents(toolEvents).length, MAX_TOOL_EVENTS);
  assert.equal(snapshotToolEvents(toolEvents)[0].id, 'tc-6');

  const beforeSentLen = sent.length;
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 888,
    method: 'session/request_permission',
    params: { sessionId: 'sess-t1', options: [{ kind: 'allow_once', optionId: 'yes' }] },
  }));
  assert.deepEqual(sent[beforeSentLen], {
    jsonrpc: '2.0',
    id: 888,
    result: { outcome: { outcome: 'cancelled' } },
  });
  assert.deepEqual(warnings, ['interaction_unavailable']);
  assert.equal(finalized[0].cause, 'interaction_unavailable');
  assert.equal(finalized[0].sendCancel, true);
});

test('2. acp-session：mcpServers 显式透传给 session/new 与 session/resume（默认 []），resume 失败不降级', async () => {
  const peerServer = [{ name: 'peer-mcp', command: 'node', args: ['run-mcp.mjs', '--mode=peer'] }];
  const calls = [];
  const hookOrder = [];

  const newRes = await initializeAcpSession({
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'initialize') return { agentCapabilities: { ok: true } };
      if (method === 'session/new') return { sessionId: 's-new-1', configOptions: [{ id: 'model', currentValue: 'm1' }] };
      throw new Error(`unexpected ${method}`);
    },
    workspaceDir: 'W:\\repo',
    mcpServers: peerServer,
    state: { sessionId: null, currentOptions: [] },
    onInitialized: async () => { hookOrder.push('init'); return { imageBlocks: [] }; },
    onSessionOpened: async () => { hookOrder.push('opened'); return true; },
  });
  assert.equal(newRes.sessionId, 's-new-1');
  assert.equal(newRes.resumed, false);
  assert.deepEqual(hookOrder, ['init', 'opened']);
  assert.deepEqual(calls.find((c) => c.method === 'session/new').params.mcpServers, peerServer);

  const resumeCalls = [];
  const resumeRes = await initializeAcpSession({
    rpc: async (method, params) => {
      resumeCalls.push({ method, params });
      if (method === 'initialize') return {};
      if (method === 'session/resume') return { sessionId: 's-old-1', configOptions: [] };
      throw new Error(`unexpected ${method}`);
    },
    workspaceDir: 'W:\\repo',
    resumeSessionId: 's-old-1',
    mcpServers: peerServer,
    state: { sessionId: null, currentOptions: [] },
  });
  assert.equal(resumeRes.resumed, true);
  assert.deepEqual(resumeCalls.find((c) => c.method === 'session/resume').params.mcpServers, peerServer);

  const defaultCalls = [];
  await initializeAcpSession({
    rpc: async (method, params) => {
      defaultCalls.push({ method, params });
      return method === 'session/new' ? { sessionId: 's-def' } : {};
    },
    workspaceDir: 'W:\\repo',
    state: { sessionId: null, currentOptions: [] },
  });
  assert.deepEqual(defaultCalls.find((c) => c.method === 'session/new').params.mcpServers, []);

  const failCalls = [];
  const stopped = [];
  const mismatchOut = await initializeAcpSession({
    rpc: async (method) => {
      failCalls.push(method);
      if (method === 'session/resume') return { sessionId: 'wrong-id' };
      return {};
    },
    workspaceDir: 'W:\\repo',
    resumeSessionId: 'expected-id',
    finalizeAndStop: async (args) => stopped.push(args),
    state: { sessionId: null, currentOptions: [] },
  });
  assert.equal(mismatchOut, null);
  assert.equal(failCalls.includes('session/new'), false);
  assert.equal(stopped[0].cause, 'resume_failed');
});

test('3. 回归 P1-5 / P2-4：stdin 不可写零未处理拒绝、stdout 提前 EOF 立即清挂起 RPC', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const deadTransport = createAcpTransport({
      getStdin: () => ({ destroyed: true, writable: false, writableEnded: true }),
      rpcTimeoutMs: 500,
      label: 'dead-test',
    });
    const res = deadTransport.startRpc('session/prompt', { prompt: [] });
    assert.equal(res.sent, false);
    assert.equal(res.error.code, 'stdin_error');
    await delay(20);
    assert.equal(unhandled.length, 0, '不调用 catch 也不得泄漏 unhandledRejection');
    await assert.rejects(res.promise, (err) => err.code === 'stdin_error');
    await assert.rejects(res.writePromise, (err) => err.code === 'stdin_error');

    const eofStdout = new PassThrough();
    const eofTransport = createAcpTransport({
      getStdin: () => ({
        destroyed: false,
        writable: true,
        writableEnded: false,
        write(_chunk, cb) {
          if (cb) queueMicrotask(() => cb(null));
          return true;
        },
      }),
      rpcTimeoutMs: 10_000,
      label: 'eof-test',
    });
    const reader = attachAcpLineReader({ stdout: eofStdout, onLine() {}, rpcChannel: eofTransport });
    const pendingRpc = eofTransport.rpc('session/prompt', {}, 10_000);
    eofStdout.end();
    await reader.closedPromise;
    await assert.rejects(pendingRpc, /EOF/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('4. 回归 Batch A #1a：createAcpLineHandler 窄放行与元数据补全/同步淘汰及负例矩阵', () => {
  const validPeerMcp = [
    {
      name: 'ovsr-peer',
      command: 'node',
      args: ['run-mcp.mjs', '--mode=peer', '--peer-port=45678', '--peer-instance-id=inst-1', '--peer-run-id=run-1', '--peer-token=deadbeef'],
      env: [],
    },
  ];
  assert.equal(hasValidInlinePeerMcpServer(validPeerMcp), true);
  assert.equal(hasValidInlinePeerMcpServer([
    { name: 'ovsr-peer', command: 'node', args: ['run-mcp.mjs', '--mode', 'peer', '--peer-run-id', 'r1', '--peer-token', 't1'] },
  ]), true);
  assert.equal(hasValidInlinePeerMcpServer([]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'other', args: ['--mode=peer', '--peer-run-id=r1', '--peer-token=t1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--mode=peer', '--peer-run-id=r1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--peer-run-id=r1', '--peer-token=t1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--mode=peer', '--peer-run-id=', '--peer-token=t1'] }]), false);

  const makeHandlerHarness = ({ approvePermission = approveInlinePeerAskPermission, sendOk = true, initialState = {} } = {}) => {
    const sent = [];
    const warnings = [];
    const progresses = [];
    const finalized = [];
    const markFinishedCalls = [];
    const toolEvents = [];
    const toolById = new Map();
    const state = {
      sessionId: 'sess-peer-1',
      settled: false,
      stopRequested: false,
      finalizePromise: null,
      endTurnReceived: false,
      promptInFlight: true,
      promptSettled: false,
      firstCause: null,
      afterToolIndex: null,
      ...initialState,
    };
    const transport = {
      sendJsonLine(payload) {
        sent.push(payload);
        return sendOk;
      },
      handleResponse() {
        return false;
      },
    };
    const handleLine = createAcpLineHandler({
      state,
      rpcChannel: transport,
      agentTextChunks: [],
      toolEvents,
      toolById,
      reportProgress(activityText, message, kind) {
        progresses.push({ activityText, message, kind });
      },
      addWarning(code) {
        warnings.push(code);
      },
      markPromptFinished(res, err) {
        markFinishedCalls.push({ res, err });
      },
      triggerFinalize(args) {
        finalized.push(args);
      },
      approvePermission,
    });
    return { state, sent, warnings, progresses, finalized, markFinishedCalls, toolEvents, toolById, handleLine };
  };

  const validRawInput = { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'ping', refs: ['1'] } };
  const allowOptions = [
    { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
  ];

  const okDirect = makeHandlerHarness();
  okDirect.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: 'sess-peer-1',
      toolCall: { toolCallId: 'tc-direct', name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput, title: 'MCP Tool ask_peer', kind: 'execute' },
      options: allowOptions,
    },
  }));
  assert.deepEqual(okDirect.sent, [{
    jsonrpc: '2.0',
    id: 'perm-1',
    result: { outcome: { outcome: 'selected', optionId: 'allow-1' } },
  }]);
  assert.deepEqual(okDirect.warnings, []);
  assert.deepEqual(okDirect.finalized, []);
  assert.equal(okDirect.progresses[0].activityText, '已放行轮内求助：ovsr-peer/ask_peer');

  const okCached = makeHandlerHarness();
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-peer-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-cached', name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput, title: 'MCP Tool ask_peer', status: 'pending' },
    },
  }));
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-peer-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cached', status: 'in_progress' } },
  }));
  assert.deepEqual(Object.keys(snapshotToolEvents(okCached.toolEvents)[0]).sort(), ['id', 'status', 'title']);
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-2',
    method: 'session/request_permission',
    params: { sessionId: 'sess-peer-1', toolCall: { toolCallId: 'tc-cached', status: 'pending' }, options: allowOptions },
  }));
  assert.deepEqual(okCached.sent[0].result, { outcome: { outcome: 'selected', optionId: 'allow-1' } });
  assert.deepEqual(okCached.warnings, []);

  for (let i = 0; i < MAX_TOOL_EVENTS; i += 1) {
    okCached.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-peer-1', update: { sessionUpdate: 'tool_call', toolCallId: `evict-${i}`, title: `e-${i}`, status: 'completed' } },
    }));
  }
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-evicted',
    method: 'session/request_permission',
    params: { sessionId: 'sess-peer-1', toolCall: { toolCallId: 'tc-cached', status: 'pending' }, options: allowOptions },
  }));
  assert.deepEqual(okCached.sent[1].result, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(okCached.warnings, ['interaction_unavailable']);

  const negativeCases = [
    { name: 'uninjected', approvePermission: null, toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    { name: 'non_ovsr_peer', toolCall: { name: 'call_mcp_tool', rawInput: { ...validRawInput, ServerName: 'evil-mcp' }, args: { ...validRawInput, ServerName: 'evil-mcp' } }, options: allowOptions },
    { name: 'non_ask_peer', toolCall: { name: 'call_mcp_tool', rawInput: { ...validRawInput, ToolName: 'exec_shell' }, args: { ...validRawInput, ToolName: 'exec_shell' } }, options: allowOptions },
    { name: 'extra_arg_key', toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'hi', cmd: 'id' } } }, options: allowOptions },
    { name: 'title_spoof', toolCall: { name: 'run_command', title: 'MCP Tool ovsr-peer ask_peer', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    { name: 'args_rawInput_mismatch_server', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: { ServerName: 'other', ToolName: 'ask_peer' } }, options: allowOptions },
    { name: 'args_rawInput_mismatch_arguments', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: { ...validRawInput, Arguments: { to: 'evil', question: 'ping', refs: ['1'] } } }, options: allowOptions },
    { name: 'only_allow_always', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: [{ optionId: 'always-1', kind: 'allow_always' }] },
    { name: 'blank_allow_once_id', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: [{ optionId: '   ', kind: 'allow_once' }] },
    { name: 'transport_blocks_allow_always_even_if_callback_true', approvePermission: () => true, toolCall: {}, options: [{ optionId: 'always-1', kind: 'allow_always' }] },
  ];
  for (const nc of negativeCases) {
    const h = makeHandlerHarness({
      approvePermission: Object.hasOwn(nc, 'approvePermission') ? nc.approvePermission : approveInlinePeerAskPermission,
    });
    h.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: `neg-${nc.name}`,
      method: 'session/request_permission',
      params: { sessionId: 'sess-peer-1', toolCall: nc.toolCall, options: nc.options },
    }));
    assert.deepEqual(h.sent[0].result, { outcome: { outcome: 'cancelled' } }, `负例 ${nc.name} 必须取消`);
    assert.deepEqual(h.warnings, ['interaction_unavailable'], `负例 ${nc.name} 必须记录 interaction_unavailable`);
    assert.equal(h.finalized[0]?.cause, 'interaction_unavailable', `负例 ${nc.name} 必须触发 finalize`);
  }

  const badSess = makeHandlerHarness();
  badSess.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'bad-sess',
    method: 'session/request_permission',
    params: { sessionId: 'wrong-session', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput }, options: allowOptions },
  }));
  assert.equal(badSess.sent[0].error.code, -32602);
  assert.deepEqual(badSess.finalized, []);

  for (const flag of ['stopRequested', 'endTurnReceived', 'settled']) {
    const ending = makeHandlerHarness({ initialState: { [flag]: true } });
    ending.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: `end-${flag}`,
      method: 'session/request_permission',
      params: { sessionId: 'sess-peer-1', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    }));
    assert.deepEqual(ending.sent[0].result, { outcome: { outcome: 'cancelled' } }, `${flag} 态必须取消`);
    assert.deepEqual(ending.warnings, [], `${flag} 态直接返回不追加告警`);
    assert.deepEqual(ending.finalized, [], `${flag} 态不重复触发 finalize`);
  }

  const writeFail = makeHandlerHarness({ sendOk: false });
  writeFail.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'write-fail',
    method: 'session/request_permission',
    params: { sessionId: 'sess-peer-1', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
  }));
  assert.equal(writeFail.markFinishedCalls.length, 1);
  assert.deepEqual(writeFail.finalized, [{ cause: 'stdin_error', sendCancel: false, errorCode: 'stdin_error' }]);
  assert.deepEqual(writeFail.warnings, []);
});
