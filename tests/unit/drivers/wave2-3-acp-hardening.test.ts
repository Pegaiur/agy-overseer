// tests/unit/drivers/wave2-3-acp-hardening.test.ts — Wave 2 权限分流（P0-1 / reject_once 原子熔断）与 Hermes/source-context 只读封口单测

import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  AcpSessionError,
  AcpTransport,
  DEFAULT_MAX_TOTAL_ACP_PERMISSION_DENIALS,
  MAX_TOOL_EVENTS,
  NATIVE_DELEGATION_POLICY_HEADER,
  READONLY_TASK_BOUNDARY_HEADER,
  applyAcpSessionConfig,
  applyObservedConfigUpdate,
  assembleAgyPromptText,
  createAcpSessionState,
  evaluateAcpPermissionRequest,
  injectReadonlyTaskBoundary,
  isHermesReadonlyTask,
  matchNarrowPermissionApproval,
  negotiateHermesSessionConfig,
  prepareCaseContext,
  resetAcpPermissionConsecutiveDenials,
  shouldResetAcpPermissionDenials,
  startAcpLifecycle,
  upsertToolCallMeta,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
} from '@ovsr/drivers';
import { assertHermesReadonlyPolicyBeforePrompt } from '../../../packages/drivers/src/hermes-acp-helpers.ts';
import { MockAcpChild } from '../../support/mock-acp-child.ts';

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

  // 4. 形态 ① 严禁 edit/delete/move（允许实证 execute）；形态 ② 严禁 edit/delete/move/execute
  for (const kind of ['edit', 'delete', 'move']) {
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
  }
  for (const kind of ['edit', 'delete', 'move', 'execute']) {
    assert.equal(
      matchNarrowPermissionApproval(
        {
          sessionId: 'sess-1',
          toolCall: { name: 'ovsr-peer/ask_peer', kind, rawInput: { to: 'rev', question: 'hi' } },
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
  // 1. 纯同步并发原子熔断：5 次 reject_once 后第 6 次立即熔断（精确文案区分连续上限）
  const tracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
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
    assert.equal(d.consecutiveDenials, i);
    assert.equal(d.totalDenials, i);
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
  assert.equal(d6.limitKind, 'consecutive');
  assert.ok(d6.message.includes('连续被拒'));
  assert.ok(tracker.warnings.includes('permission_denial_limit_exceeded'));

  // 2. 仅有 reject_always（无 reject_once）与启前（promptWriteState='not_called'）均不可局部拒绝
  const trackerAlways: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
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

  const trackerPre: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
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

  // 3. source-context：[只读任务边界] 已迁出背景包裹，统一在结构化系统纪律区注入（write 仅注入 [原生委派边界]）
  const roCase = prepareCaseContext({
    caseRecord: { caseId: 'c-ro', template: 'consult', segment: 1, brief: 'review only' },
    access: 'read',
  });
  assert.equal(roCase.sections.some((s) => s.includes(READONLY_TASK_BOUNDARY_HEADER)), false);

  const assembledRead = assembleAgyPromptText({ brief: 'check code', access: 'read' });
  assert.ok(assembledRead.includes(READONLY_TASK_BOUNDARY_HEADER));
  assert.ok(assembledRead.includes(NATIVE_DELEGATION_POLICY_HEADER));
  assert.equal(injectReadonlyTaskBoundary(assembledRead), assembledRead, '只读边界注入必须幂等无重复');

  const assembledWrite = assembleAgyPromptText({ brief: 'edit code', access: 'write' });
  assert.equal(assembledWrite.includes(READONLY_TASK_BOUNDARY_HEADER), false);
  assert.ok(assembledWrite.includes(NATIVE_DELEGATION_POLICY_HEADER));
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

test('D-01：applyObservedConfigUpdate 与 set_config_option 局部数组回包按 id 合并且不抹除 edit_approval_policy', async () => {
  const state = createAcpSessionState();
  state.sessionId = 's-merge';
  state.configOptions = [
    { id: 'model', category: 'model', currentValue: 'anthropic:claude', options: [{ value: 'anthropic:claude' }, { value: 'openai:gpt-5' }] },
    { id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
  ];

  // 1. 异步 config_option_update 局部数组省略 edit_approval_policy 并追加新项 -> 保留原 edit_approval_policy
  applyObservedConfigUpdate(state, {
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'openai:gpt-5' },
      { id: 'extra_flag', currentValue: 'on' },
    ],
  });
  assert.equal(state.configObserved['model'], 'openai:gpt-5');
  assert.equal(state.configOptions.find((o) => o.id === 'edit_approval_policy')?.currentValue, 'ask');
  assert.equal(state.configOptions.find((o) => o.id === 'extra_flag')?.currentValue, 'on');
  assert.doesNotThrow(() => assertHermesReadonlyPolicyBeforePrompt(state, { readonlyTask: true }));

  // 2. 公共 session/set_config_option 返回局部数组同样按 id 合并，且不覆写未回传的 edit_approval_policy
  const out = new PassThrough();
  const transport = new AcpTransport({
    stdin: new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'session/set_config_option') {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', category: 'model', currentValue: 'anthropic:claude' }] } })}\n`);
        }
        cb();
      },
    }),
    stdout: out,
  });
  try {
    await applyAcpSessionConfig(transport, state, { model: 'anthropic:claude' });
    assert.equal(state.configObserved['model'], 'anthropic:claude');
    assert.equal(state.configOptions.find((o) => o.id === 'edit_approval_policy')?.currentValue, 'ask');
    // 3. 局部推送将 edit_approval_policy 改为 workspace_session 后立即触发只读拦截
    applyObservedConfigUpdate(state, {
      configOptions: [{ id: 'edit_approval_policy', category: 'edit_approval_policy', currentValue: 'workspace_session' }],
    });
    assert.throws(
      () => assertHermesReadonlyPolicyBeforePrompt(state, { readonlyTask: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'readonly_policy_downgrade_failed',
    );
  } finally {
    transport.close();
  }
});

test('D-02：shouldResetAcpPermissionDenials 纯函数守卫与「连续 + 总上限」双阈值（总计数永不清零）', () => {
  assert.equal(DEFAULT_MAX_TOTAL_ACP_PERMISSION_DENIALS, 15);
  assert.equal(shouldResetAcpPermissionDenials('agent_message_chunk', { content: { type: 'text', text: '进展' } }), false);
  assert.equal(shouldResetAcpPermissionDenials('agent_message_chunk', { text: 'top-level ok' }), false);
  assert.equal(shouldResetAcpPermissionDenials('agent_thought_chunk', { text: 'thinking' }), false);
  assert.equal(shouldResetAcpPermissionDenials('usage_update', { used: 100 }), false);
  assert.equal(shouldResetAcpPermissionDenials('tool_call_update', { status: 'completed' }), false, '缺工具身份不得清零');
  assert.equal(shouldResetAcpPermissionDenials('tool_call_update', { toolCallId: 't1', status: 'completed' }), true);
  assert.equal(shouldResetAcpPermissionDenials('tool_call', { toolCallId: 't1', status: 'completed' }), false);
  for (const status of ['failed', 'cancelled', 'rejected', 'in_progress', 'pending']) {
    assert.equal(shouldResetAcpPermissionDenials('tool_call_update', { toolCallId: 't1', status }), false, `不得在 status=${status} 清零`);
  }

  // 连续上限 3、总上限 6：每 2 次被拒后清零连续计数，前 6 次全部 reject_once，第 7 次触达累计总上限熔断
  const tracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const params = {
    sessionId: 's-dual',
    toolCall: { name: 'exec', kind: 'execute' },
    options: [{ optionId: 'deny', kind: 'reject_once' }],
  };
  for (let round = 0; round < 3; round += 1) {
    for (let i = 1; i <= 2; i += 1) {
      const d = evaluateAcpPermissionRequest({
        params,
        sessionId: 's-dual',
        promptWriteState: 'confirmed',
        firstStopCause: null,
        tracker,
        maxDenials: 3,
        maxTotalDenials: 6,
      });
      assert.equal(d.action, 'reject_once');
      assert.equal(d.consecutiveDenials, i);
      assert.equal(d.totalDenials, round * 2 + i);
    }
    resetAcpPermissionConsecutiveDenials(tracker);
  }
  const d7 = evaluateAcpPermissionRequest({
    params,
    sessionId: 's-dual',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    tracker,
    maxDenials: 3,
    maxTotalDenials: 6,
  });
  assert.equal(d7.action, 'cancel_and_stop');
  assert.equal(d7.limitExceeded, true);
  assert.equal(d7.limitKind, 'total');
  assert.ok(d7.message.includes('累计被拒'));
  assert.equal(d7.message.includes('连续被拒'), false);
});

test('D-02 生命周期集成：合法进展清零连续计数，非进展不清零，总上限精准熔断', async () => {
  const out = new PassThrough();
  const responses: Array<{ id?: number; result?: { outcome?: { outcome?: string } } }> = [];
  let child!: MockAcpChild;
  const sendPerm = (id: number) =>
    out.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 's-d02', toolCall: { name: 'exec', kind: 'execute' }, options: [{ optionId: 'deny', kind: 'reject_once' }] } })}\n`);
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      for (const line of chunk.toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: { outcome?: { outcome?: string } } };
        if (!msg.method && msg.id !== undefined) {
          responses.push(msg);
          if (msg.id === 1001) {
            // 非进展与纯正文不得清零连续计数；仅明确成功的工具执行清零连续计数但保留总计数
            out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-d02', update: { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'in_progress' } } })}\n`);
            out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-d02', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'text alone does not reset' } } } })}\n`);
            out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-d02', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } } })}\n`);
            sendPerm(1002);
          } else if (msg.id === 1002) {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-d02', update: { sessionUpdate: 'tool_call', toolCallId: 't2', status: 'in_progress' } } })}\n`);
            out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-d02', update: { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' } } })}\n`);
            sendPerm(1003);
          } else if (msg.id === 1003) {
            sendPerm(1004);
          }
          continue;
        }
        if (msg.method === 'initialize') out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        else if (msg.method === 'session/new') out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-d02' } })}\n`);
        else if (msg.method === 'session/prompt') sendPerm(1001);
      }
      cb();
    },
  });
  stdin.on('finish', () => child.exitClean(0));
  child = new MockAcpChild(stdin, out);
  const outcome = await startAcpLifecycle({
    runId: 'run-d02-total',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    maxPermissionDenials: 2,
    maxTotalPermissionDenials: 3,
    stopBudgetMs: 600,
    spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'go' }],
  }).wait();
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'interaction_unavailable');
  assert.ok(String(outcome.message ?? '').includes('累计被拒'));
  assert.equal(responses.filter((r) => r.result?.outcome?.outcome === 'selected').length, 3);
});

test('D-02 返工回归：缺失或空字符串 sessionId 的文本通知不得清零连续拒绝计数', async () => {
  for (const label of ['missing', 'empty'] as const) {
    const out = new PassThrough();
    const responses: Array<{ id?: number; result?: { outcome?: { outcome?: string } } }> = [];
    let child!: MockAcpChild;
    const sendPerm = (id: number) =>
      out.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 's-sid', toolCall: { name: 'exec', kind: 'execute' }, options: [{ optionId: 'deny', kind: 'reject_once' }] } })}\n`);
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: { outcome?: { outcome?: string } } };
          if (!msg.method && msg.id !== undefined) {
            responses.push(msg);
            if (msg.id === 1101) {
              const params =
                label === 'empty'
                  ? { sessionId: '', update: { sessionUpdate: 'tool_call_update', toolCallId: 't-fake', status: 'completed' } }
                  : { update: { sessionUpdate: 'tool_call_update', toolCallId: 't-fake', status: 'completed' } };
              out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params })}\n`);
              sendPerm(1102);
            }
            continue;
          }
          if (msg.method === 'initialize') out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          else if (msg.method === 'session/new') out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-sid' } })}\n`);
          else if (msg.method === 'session/prompt') sendPerm(1101);
        }
        cb();
      },
    });
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const outcome = await startAcpLifecycle({
      runId: `run-d02-sid-${label}`,
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      maxPermissionDenials: 1,
      maxTotalPermissionDenials: 10,
      stopBudgetMs: 600,
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'go' }],
    }).wait();
    assert.equal(outcome.status, 'blocked', `${label} sessionId 不得清零连续计数`);
    assert.ok(String(outcome.message ?? '').includes('连续被拒'), `${label} 应触发连续上限`);
    assert.equal(responses.find((r) => r.id === 1102)?.result?.outcome?.outcome, 'cancelled', `${label} 第 2 次应被 cancelled`);
  }
});

test('D-01: 同 id 局部数组更新省略 category 时保留原分类并更新 observed，只读复核准确拦截', () => {
  const state = createAcpSessionState();
  state.configOptions = [{ id: 'policy', category: 'edit_approval_policy', currentValue: 'ask', value: 'ask' }];
  applyObservedConfigUpdate(state, {
    configOptions: [{ id: 'policy', currentValue: 'workspace_session' }],
  });
  assert.equal(state.configOptions[0]?.category, 'edit_approval_policy');
  assert.equal(state.configObserved['mode'], 'workspace_session');
  assert.throws(
    () => assertHermesReadonlyPolicyBeforePrompt(state, { readonlyTask: true }),
    (err: unknown) => err instanceof AcpSessionError && err.reason === 'readonly_policy_downgrade_failed',
  );
});

test('Wave 1.2 脱敏拒收细分诊断：pre_start / missing_reject_once / consecutive_limit / total_limit / stop_in_progress 与窄放行零记账', () => {
  const peerServers = [{ name: 'ovsr-peer', command: 'node', args: [] }];
  const peerRule = { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['rev'] };

  // 1. 合法 ovsr-peer/ask_peer 仅含 allow_once（无 reject_once）-> 立即获准，零拒收、零诊断、不判 missing_reject_once
  const allowTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const allowed = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's-peer',
      toolCall: {
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'rev', question: 'ok?' } },
      },
      options: [{ optionId: 'allow-only', kind: 'allow_once' }],
    },
    sessionId: 's-peer',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    peerToolApproval: peerRule,
    injectedMcpServers: peerServers,
    tracker: allowTracker,
  });
  assert.equal(allowed.action, 'allow_once');
  assert.equal(allowTracker.totalDenials, 0);
  assert.equal(allowTracker.lastDiagnostic, undefined);
  assert.deepEqual(allowTracker.warnings, []);

  // 2. 启前未获窄放行 -> pre_start + 去重 offeredOptionKinds
  const preTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const dPre = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's-pre',
      toolCall: { name: 'exec', title: 'SECRET_CMD --token=123' },
      options: [
        { optionId: 'a1', kind: 'allow_once' },
        { optionId: 'a2', kind: 'allow_once' },
        { optionId: 'r1', kind: 'reject_once' },
      ],
    },
    sessionId: 's-pre',
    promptWriteState: 'not_called',
    firstStopCause: null,
    tracker: preTracker,
  });
  assert.equal(dPre.action, 'cancel_and_stop');
  if (dPre.action === 'cancel_and_stop') {
    assert.deepEqual(dPre.diagnostic, {
      reason: 'pre_start',
      tool: 'exec',
      offeredOptionKinds: ['allow_once', 'reject_once'],
    });
  }

  // 3. 在途缺 reject_once（含越出 allowedTargets 的 ask_peer）-> missing_reject_once + offeredOptionKinds
  const missTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const dMiss = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's-miss',
      toolCall: {
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'evil-peer', question: 'SECRET' } },
      },
      options: [{ optionId: 'allow-only', kind: 'allow_once' }],
    },
    sessionId: 's-miss',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    peerToolApproval: peerRule,
    injectedMcpServers: peerServers,
    tracker: missTracker,
  });
  assert.equal(dMiss.action, 'cancel_and_stop');
  if (dMiss.action === 'cancel_and_stop') {
    assert.deepEqual(dMiss.diagnostic, {
      reason: 'missing_reject_once',
      tool: 'call_mcp_tool',
      offeredOptionKinds: ['allow_once'],
    });
  }

  // 4. 连续上限与累计上限诊断
  const conTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const rejectParams = {
    sessionId: 's-lim',
    toolCall: { name: 'exec' },
    options: [{ optionId: 'deny', kind: 'reject_once' }],
  };
  evaluateAcpPermissionRequest({ params: rejectParams, sessionId: 's-lim', promptWriteState: 'confirmed', firstStopCause: null, tracker: conTracker, maxDenials: 1, maxTotalDenials: 10 });
  const dCon = evaluateAcpPermissionRequest({ params: rejectParams, sessionId: 's-lim', promptWriteState: 'confirmed', firstStopCause: null, tracker: conTracker, maxDenials: 1, maxTotalDenials: 10 });
  assert.equal(dCon.action, 'cancel_and_stop');
  if (dCon.action === 'cancel_and_stop') {
    assert.equal(dCon.diagnostic?.reason, 'consecutive_limit');
    assert.deepEqual(dCon.diagnostic?.offeredOptionKinds, ['reject_once']);
  }

  const totTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  evaluateAcpPermissionRequest({ params: rejectParams, sessionId: 's-lim', promptWriteState: 'confirmed', firstStopCause: null, tracker: totTracker, maxDenials: 5, maxTotalDenials: 1 });
  resetAcpPermissionConsecutiveDenials(totTracker);
  const dTot = evaluateAcpPermissionRequest({ params: rejectParams, sessionId: 's-lim', promptWriteState: 'confirmed', firstStopCause: null, tracker: totTracker, maxDenials: 5, maxTotalDenials: 1 });
  assert.equal(dTot.action, 'cancel_and_stop');
  if (dTot.action === 'cancel_and_stop') {
    assert.equal(dTot.diagnostic?.reason, 'total_limit');
  }

  // 5. stop_in_progress：不递增计数、不污染 warnings、不覆写既有首因诊断
  const stopTracker: AcpPermissionDenialTracker = { consecutiveDenials: 0, totalDenials: 0, warnings: [] };
  const dStop = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's-stop',
      toolCall: { name: 'exec' },
      options: [{ optionId: 'a', kind: 'allow_once' }],
    },
    sessionId: 's-stop',
    promptWriteState: 'confirmed',
    firstStopCause: 'user_stop',
    tracker: stopTracker,
  });
  assert.equal(dStop.action, 'cancel_and_stop');
  assert.equal(stopTracker.totalDenials, 0);
  assert.equal(stopTracker.stopInProgressCount, 1);
  assert.deepEqual(stopTracker.lastDiagnostic, {
    reason: 'stop_in_progress',
    tool: 'exec',
    offeredOptionKinds: ['allow_once'],
    stopCause: 'user_stop',
  });
  // 若已有首因诊断（如 missing_reject_once），后续 stop_in_progress 仅递增计数绝不覆写首因
  evaluateAcpPermissionRequest({
    params: { sessionId: 's-miss', toolCall: { name: 'exec' }, options: [] },
    sessionId: 's-miss',
    promptWriteState: 'confirmed',
    firstStopCause: 'interaction_unavailable',
    tracker: missTracker,
  });
  assert.equal(missTracker.stopInProgressCount, 1);
  assert.equal(missTracker.lastDiagnostic?.reason, 'missing_reject_once');
});
