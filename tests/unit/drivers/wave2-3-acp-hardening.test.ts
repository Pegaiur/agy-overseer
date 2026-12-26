// tests/unit/drivers/wave2-3-acp-hardening.test.ts — Wave 2 权限分流（P0-1 / reject_once 原子熔断）与 Hermes/source-context 只读封口单测

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  AcpSessionError,
  AcpTransport,
  MAX_TOOL_EVENTS,
  READONLY_TASK_BOUNDARY_HEADER,
  assembleAgyPromptText,
  createAcpSessionState,
  evaluateAcpPermissionRequest,
  injectReadonlyTaskBoundary,
  isHermesReadonlyTask,
  matchNarrowPermissionApproval,
  negotiateHermesSessionConfig,
  prepareCaseContext,
  startAcpLifecycle,
  upsertToolCallMeta,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
} from '@ovsr/drivers';
import { assertHermesReadonlyPolicyBeforePrompt } from '../../../packages/drivers/src/hermes-acp-helpers.ts';

class MockAcpChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable;
  stdout: PassThrough;
  stderr = new PassThrough();

  constructor(stdin: Writable, stdout: PassThrough) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
  }

  exitClean(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

test('P0-1 窄权限白名单：call_mcp_tool 嵌套校验、args 冲突拒绝、直连归一冲突、禁 kind、reqSessionId 与私域 toolCallMetaById 缓存', () => {
  const peerServers = [{ name: 'ovsr-peer', command: 'node', args: [] }];
  const rule = { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['rev'] };
  const allowOpts = [{ optionId: 'allow-1', kind: 'allow_once' }];

  // 1. 真实 AGY CLI call_mcp_tool 嵌套形态（无 args 与一致 args 均放行）
  const agyPayload = {
    ServerName: 'ovsr-peer',
    ToolName: 'ask_peer',
    Arguments: { to: 'rev', question: 'check diff?' },
  };
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: { name: 'call_mcp_tool', title: 'Calling ask_peer', rawInput: agyPayload },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    'allow-1',
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: { name: 'call_mcp_tool', rawInput: agyPayload, args: structuredClone(agyPayload) },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    'allow-1',
  );

  // 2. call_mcp_tool 的 args 与 rawInput 冲突、ServerName 漂移或多余字段一律拒绝
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: agyPayload,
          args: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'rev', question: 'tampered' } },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: { ...agyPayload, ExtraField: true },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );

  // 3. 标准直连 MCP 形态：3 种合法形态一致放行，name/title/serverName 冲突必拒
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: {
          name: 'ovsr-peer/ask_peer',
          title: 'mcp__ovsr-peer__ask_peer',
          serverName: 'ovsr-peer',
          rawInput: { to: 'rev', question: 'hello' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    'allow-1',
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: {
          name: 'write_file',
          title: 'ovsr-peer/ask_peer',
          rawInput: { to: 'rev', question: 'hello' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: {
          name: 'ask_peer',
          serverName: 'other-server',
          rawInput: { to: 'rev', question: 'hello' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );

  // 4. 显式拒绝 toolCall.kind ∈ {edit, delete, move, execute}（两类形态均拒）
  for (const kind of ['edit', 'delete', 'move', 'execute']) {
    assert.equal(
      matchNarrowPermissionApproval(
        {
          sessionId: 'sess-1',
          toolCall: { name: 'call_mcp_tool', kind, rawInput: agyPayload },
          options: allowOpts,
        },
        rule,
        peerServers,
        { expectedSessionId: 'sess-1' },
      ),
      null,
      `call_mcp_tool 必须拒绝 kind=${kind}`,
    );
    assert.equal(
      matchNarrowPermissionApproval(
        {
          sessionId: 'sess-1',
          toolCall: { title: 'ovsr-peer/ask_peer', kind, rawInput: { to: 'rev', question: 'hi' } },
          options: allowOpts,
        },
        rule,
        peerServers,
        { expectedSessionId: 'sess-1' },
      ),
      null,
      `直连形态必须拒绝 kind=${kind}`,
    );
  }

  // 5. 强检 expectedSessionId：缺失 sessionId 或不匹配均拒
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { name: 'call_mcp_tool', rawInput: agyPayload },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-other',
        toolCall: { name: 'call_mcp_tool', rawInput: agyPayload },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1' },
    ),
    null,
  );

  // 6. 私域有界 toolCallMetaById 缓存补全仅带 toolCallId 的权限请求，并同步按 MAX_TOOL_EVENTS 淘汰旧项
  const cache = new Map<string, AcpToolCallMeta>();
  for (let i = 0; i < MAX_TOOL_EVENTS + 5; i += 1) {
    upsertToolCallMeta(
      cache,
      { toolCallId: `tc-${i}`, name: 'call_mcp_tool', rawInput: agyPayload },
      MAX_TOOL_EVENTS,
    );
  }
  assert.equal(cache.size, MAX_TOOL_EVENTS);
  assert.equal(cache.has('tc-0'), false, '最旧缓存项应与 toolEvents 同步淘汰');
  const latestId = `tc-${MAX_TOOL_EVENTS + 4}`;
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-1',
        toolCall: { toolCallId: latestId },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-1', toolCallMetaById: cache },
    ),
    'allow-1',
  );
});

test('ACP 权限两级分流：在途 reject_once 恢复、并发同步原子熔断、严禁 reject_always、启前保留 preStartBlocked 与缓存零泄漏', async () => {
  // 1. 纯同步并发原子熔断：5 次 reject_once 后第 6 次立即熔断
  const tracker: AcpPermissionDenialTracker = { denialCount: 0, warnings: [] };
  const reqParams = {
    sessionId: 's-1',
    toolCall: { name: 'write_file', kind: 'edit', rawInput: { path: 'a.txt' } },
    options: [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ],
  };
  for (let i = 1; i <= 5; i += 1) {
    const d = evaluateAcpPermissionRequest({
      params: reqParams,
      sessionId: 's-1',
      promptWriteState: 'confirmed',
      firstStopCause: null,
      tracker,
    });
    assert.equal(d.action, 'reject_once');
    assert.equal(d.denialCount, i);
  }
  assert.deepEqual(tracker.warnings, ['permission_denied:write_file']);
  const d6 = evaluateAcpPermissionRequest({
    params: reqParams,
    sessionId: 's-1',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    tracker,
  });
  assert.equal(d6.action, 'cancel_and_stop');
  assert.equal(d6.limitExceeded, true);
  assert.ok(tracker.warnings.includes('permission_denial_limit_exceeded'));

  // 2. 仅有 reject_always（无 reject_once）与启前（promptWriteState='not_called'）均不可局部拒绝
  const trackerAlways: AcpPermissionDenialTracker = { denialCount: 0, warnings: [] };
  const dAlways = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's-1',
      toolCall: { name: 'write_file', kind: 'edit' },
      options: [{ optionId: 'deny-all', kind: 'reject_always' }],
    },
    sessionId: 's-1',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    tracker: trackerAlways,
  });
  assert.equal(dAlways.action, 'cancel_and_stop');
  assert.equal(dAlways.limitExceeded, false);

  const trackerPre: AcpPermissionDenialTracker = { denialCount: 0, warnings: [] };
  const dPre = evaluateAcpPermissionRequest({
    params: reqParams,
    sessionId: 's-1',
    promptWriteState: 'not_called',
    firstStopCause: null,
    tracker: trackerPre,
  });
  assert.equal(dPre.action, 'cancel_and_stop');

  // 3. 生命周期内：toolCallMetaById 补全窄放行且绝不落入 toolEvents；在途 reject_once 后模型继续完成 end_turn
  {
    const out = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    const activities: Array<{ label: string; toolEvents?: readonly Readonly<Record<string, unknown>>[] }> = [];
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: unknown };
          if (!msg.method && msg.id !== undefined) {
            responses.push(msg as Record<string, unknown>);
            if (msg.id === 802) {
              out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-live', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered ok' } } } })}\n`);
              out.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })}\n`);
            }
            continue;
          }
          if (msg.method === 'initialize') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-live' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            // 先推 tool_call 载荷，再发仅带 toolCallId 的权限请求（验证缓存补全且绝不泄漏 rawInput 至 toolEvents）
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-live',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-peer-1',
                  name: 'call_mcp_tool',
                  title: 'Ask Peer',
                  status: 'in_progress',
                  rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'rev', question: 'SECRET_RAW_INPUT' } },
                },
              },
            })}\n`);
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 801,
              method: 'session/request_permission',
              params: {
                sessionId: 's-live',
                toolCall: { toolCallId: 'tc-peer-1' },
                options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
              },
            })}\n`);
            // 再发未授权写文件权限请求 -> 走工具级 reject_once 后继续完成
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 802,
              method: 'session/request_permission',
              params: {
                sessionId: 's-live',
                toolCall: { name: 'write_file', kind: 'edit', rawInput: { path: 'x.ts' } },
                options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }],
              },
            })}\n`);
          } else if (msg.method === 'session/close') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            setImmediate(() => child.exitClean(0));
          }
        }
        cb();
      },
    });
    child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: 'run-reject-once-ok',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      mcpServers: [{ name: 'ovsr-peer' }],
      peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['rev'] },
      hooks: {
        onActivity(label, _phase, _kind, meta) {
          activities.push({ label, toolEvents: meta?.toolEvents });
        },
      },
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'go' }],
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reportText, 'recovered ok');
    const r801 = responses.find((r) => r['id'] === 801) as { result?: { outcome?: { outcome?: string; optionId?: string } } };
    const r802 = responses.find((r) => r['id'] === 802) as { result?: { outcome?: { outcome?: string; optionId?: string } } };
    assert.equal(r801.result?.outcome?.outcome, 'selected');
    assert.equal(r801.result?.outcome?.optionId, 'allow-once');
    assert.equal(r802.result?.outcome?.outcome, 'selected');
    assert.equal(r802.result?.outcome?.optionId, 'deny-1');
    const warnings = (outcome.result?.['warnings'] as string[]) ?? [];
    assert.ok(warnings.includes('permission_denied:write_file'));
    assert.ok(activities.some((a) => a.label === 'permission_denied:write_file'));
    assert.equal(JSON.stringify(outcome.result?.['toolEvents'] ?? []).includes('SECRET_RAW_INPUT'), false, '私域 toolCallMetaById 绝不可泄漏至 toolEvents');
  }

  // 4. 并发同步原子熔断（同一批涌入 4 个请求、上限 2）：仅前 2 个收 selected(deny)，第 3/4 个收 cancelled 且触发 interaction_unavailable
  {
    const out = new PassThrough();
    const responses: Array<{ id?: number; result?: { outcome?: { outcome?: string; optionId?: string } } }> = [];
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: { outcome?: { outcome?: string; optionId?: string } } };
          if (!msg.method && msg.id !== undefined) {
            responses.push(msg);
            // 故意延迟写回调，验证同步原子计数绝不在 await 后被并发穿透
            setTimeout(() => cb(), 15);
            return;
          }
          if (msg.method === 'initialize') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-burst' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            // 同一 tick 连续灌入 4 个未授权权限请求
            const burst = [901, 902, 903, 904]
              .map((reqId) =>
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: reqId,
                  method: 'session/request_permission',
                  params: {
                    sessionId: 's-burst',
                    toolCall: { name: 'run_shell', kind: 'execute' },
                    options: [{ optionId: 'deny', kind: 'reject_once' }],
                  },
                }),
              )
              .join('\n');
            out.write(`${burst}\n`);
          }
        }
        cb();
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const handle = startAcpLifecycle({
      runId: 'run-burst-limit',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      maxPermissionDenials: 2,
      stopBudgetMs: 600,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'burst' }],
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable');
    const selectedCount = responses.filter((r) => r.result?.outcome?.outcome === 'selected').length;
    assert.equal(selectedCount, 2, '同步原子计数必须精确拦截并发穿透，仅放行 2 次 reject_once');
    assert.ok(((outcome.result?.['warnings'] as string[]) ?? []).includes('permission_denial_limit_exceeded'));
  }
});

test('hermes-acp 只读封口（含 consult 与显式 mode 拦截）及 source-context 只读边界注入', async () => {
  // 1. isHermesReadonlyTask 将缺省 access 下的 consult 归入只读
  assert.equal(isHermesReadonlyTask({ purpose: 'consult' }), true);
  assert.equal(isHermesReadonlyTask({ access: 'write', purpose: 'consult' }), false);
  assert.equal(isHermesReadonlyTask({ access: 'read', purpose: 'implement' }), true);

  // 2. negotiateHermesSessionConfig 与 assertHermesReadonlyPolicyBeforePrompt 均封堵显式非 ask mode 绕过
  const transport = new AcpTransport({
    stdin: new Writable({ write(_c, _e, cb) { cb(); } }),
    stdout: new PassThrough(),
  });
  try {
    const state = createAcpSessionState();
    state.sessionId = 'h-ro-1';
    state.configOptions = [
      { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
    ];
    for (const bypassMode of ['workspace_session', 'auto']) {
      await assert.rejects(
        () =>
          negotiateHermesSessionConfig(transport, state, {
            mode: bypassMode,
            readonlyTask: true,
            timeoutMs: 1_000,
          }),
        (err: unknown) => err instanceof AcpSessionError && err.reason === 'readonly_policy_downgrade_failed',
      );
      assert.throws(
        () => assertHermesReadonlyPolicyBeforePrompt(state, { readonlyTask: true, explicitMode: bypassMode }),
        (err: unknown) => err instanceof AcpSessionError && err.reason === 'readonly_policy_downgrade_failed',
      );
    }
  } finally {
    transport.close();
  }

  // 3. source-context 在 access === 'read' 时幂等注入只读任务边界说明，access === 'write' 不注入
  const roCase = prepareCaseContext({
    caseRecord: { caseId: 'c-ro', template: 'consult', segment: 1, brief: 'review only' },
    access: 'read',
  });
  assert.ok(roCase.sections.some((s) => s.includes(READONLY_TASK_BOUNDARY_HEADER)));

  const assembledRead = assembleAgyPromptText({ brief: 'check code', access: 'read' });
  assert.ok(assembledRead.includes(READONLY_TASK_BOUNDARY_HEADER));
  assert.equal(injectReadonlyTaskBoundary(assembledRead), assembledRead, '只读边界注入必须幂等无重复');

  const assembledWrite = assembleAgyPromptText({ brief: 'edit code', access: 'write' });
  assert.equal(assembledWrite.includes(READONLY_TASK_BOUNDARY_HEADER), false);
});

test('盲审回归（P2-1）：直调白名单拒绝 args 孤立顶替主参数及空白填充工具名/服务名', () => {
  const peer = { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['m2'] };
  const peerServers = [{ name: 'ovsr-peer', type: 'http' as const, url: 'http://127.0.0.1:41234/peer' }];
  const opts = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];

  // 仅带 title + args（缺少 rawInput/arguments/input）必须拒绝放行
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-p21',
        toolCall: { title: 'ovsr-peer/ask_peer', args: { to: 'm2', question: 'hi' } },
        options: opts,
      },
      peer,
      peerServers,
      { expectedSessionId: 'sess-p21' },
    ),
    null,
  );

  // 带空白填充的工具名或服务名必须严格拒绝
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-p21',
        toolCall: { toolName: ' ovsr-peer/ask_peer ', rawInput: { to: 'm2', question: 'hi' } },
        options: opts,
      },
      peer,
      peerServers,
      { expectedSessionId: 'sess-p21' },
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-p21',
        toolCall: { server: ' ovsr-peer ', name: 'ask_peer', rawInput: { to: 'm2', question: 'hi' } },
        options: opts,
      },
      peer,
      peerServers,
      { expectedSessionId: 'sess-p21' },
    ),
    null,
  );
});
