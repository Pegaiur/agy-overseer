// tests/unit/drivers/acp-peer-permission-and-empty-output.test.ts — Wave 1 实证窄权限（含 _meta 缓存与冲突即拒）及 ACP 空回仲裁纯单元测试

import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  MAX_TOOL_EVENTS,
  arbitrateAcpOutcome,
  matchNarrowPermissionApproval,
  selectAcpSummarySource,
  startAcpLifecycle,
  upsertToolCallMeta,
  type AcpToolCallMeta,
} from '@ovsr/drivers';
import { MockAcpChild } from '../../support/mock-acp-child.ts';

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

const SETTLED_EV = {
  protocolStop: true,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

test('Wave 1.2 实证形态 ①（call_mcp_tool + kind:execute）放行、危险 kind 拒收、形态 ② 禁 title-only 与禁 execute、_meta 缓存冲突即拒', () => {
  const peerServers = [{ name: 'ovsr-peer', command: 'node', args: [] }];
  const rule = { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['advisor'] };
  const allowOpts = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  // 1. 真实 agy.exe acp 线缆实证载荷（name='call_mcp_tool' + kind='execute' + 闭合 rawInput/args 深度一致）
  const empiricalPayload = {
    ServerName: 'ovsr-peer',
    ToolName: 'ask_peer',
    Arguments: { to: 'advisor', question: '请核查方案边界' },
  };
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          toolCallId: 'tc-real-1',
          name: 'call_mcp_tool',
          kind: 'execute',
          title: 'MCP Tool ask_peer',
          rawInput: empiricalPayload,
          args: structuredClone(empiricalPayload),
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    'allow',
  );
  // 形态 ① 允许省略 args（仅闭合 rawInput）但 args 存在时必须与 rawInput 深度一致
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          title: 'MCP Tool ask_peer',
          rawInput: empiricalPayload,
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    'allow',
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: empiricalPayload,
          args: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'advisor', question: 'tampered' } },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    null,
  );

  // 2. 形态 ① 仍严禁 edit / delete / move，且目标不在白名单或服务名冲突均拒
  for (const kind of ['edit', 'delete', 'move']) {
    assert.equal(
      matchNarrowPermissionApproval(
        {
          sessionId: 'sess-real',
          toolCall: { name: 'call_mcp_tool', kind, rawInput: empiricalPayload },
          options: allowOpts,
        },
        rule,
        peerServers,
        { expectedSessionId: 'sess-real' },
      ),
      null,
      `形态 ① 必须拒绝危险 kind=${kind}`,
    );
  }
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'unlisted-target', question: 'hi' } },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    null,
    '单变量负例：目标成员不在 allowedTargets 时必须拒绝',
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: { ServerName: 'other-mcp', ToolName: 'ask_peer', Arguments: { to: 'advisor', question: 'hi' } },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    null,
  );

  // 3. 形态 ②：彻底禁止仅凭 title（含带服务名前缀 title:'ovsr-peer/ask_peer'）独立认证，且继续严禁 kind:'execute'
  for (const fakeTitle of ['ovsr-peer/ask_peer', 'mcp__ovsr-peer__ask_peer', 'ask_peer']) {
    assert.equal(
      matchNarrowPermissionApproval(
        {
          sessionId: 'sess-real',
          toolCall: {
            title: fakeTitle,
            serverName: 'ovsr-peer',
            rawInput: { to: 'advisor', question: 'spoofed' },
          },
          options: allowOpts,
        },
        rule,
        peerServers,
        { expectedSessionId: 'sess-real' },
      ),
      null,
      `形态 ② 绝不可仅凭 title=${fakeTitle} 通过认证`,
    );
  }
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'ovsr-peer/ask_peer',
          kind: 'execute',
          rawInput: { to: 'advisor', question: 'hi' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    null,
    '形态 ② 必须继续拒绝 kind=execute',
  );
  // 形态 ② 带结构化 name/toolName + 合法 _meta.serverName 且非危险 kind 放行
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'ask_peer',
          _meta: { serverName: 'ovsr-peer' },
          rawInput: { to: 'advisor', question: 'structured ok' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    'allow',
  );
  // 形态 ② 结构化 name 合法但 title 冲突仍拒
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: {
          name: 'ovsr-peer/ask_peer',
          title: 'shell/exec',
          rawInput: { to: 'advisor', question: 'conflict title' },
        },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real' },
    ),
    null,
  );

  // 4. toolCallMetaById 缓存 _meta 仅补缺、任一字段冲突即拒
  const cache = new Map<string, AcpToolCallMeta>();
  upsertToolCallMeta(
    cache,
    {
      toolCallId: 'tc-meta-ok',
      name: 'ask_peer',
      _meta: { serverName: 'ovsr-peer', toolName: 'ask_peer' },
      rawInput: { to: 'advisor', question: 'via cache' },
    },
    MAX_TOOL_EVENTS,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: { toolCallId: 'tc-meta-ok' },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real', toolCallMetaById: cache },
    ),
    'allow',
  );

  // 缓存 kind='edit' 但权限请求改称 kind='execute' -> 冲突即拒
  upsertToolCallMeta(
    cache,
    {
      toolCallId: 'tc-kind-conflict',
      name: 'call_mcp_tool',
      kind: 'edit',
      rawInput: empiricalPayload,
    },
    MAX_TOOL_EVENTS,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: { toolCallId: 'tc-kind-conflict', kind: 'execute' },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real', toolCallMetaById: cache },
    ),
    null,
  );

  // 缓存 _meta 与权限请求 _meta 冲突 -> 冲突即拒
  upsertToolCallMeta(
    cache,
    {
      toolCallId: 'tc-meta-conflict',
      name: 'call_mcp_tool',
      kind: 'execute',
      _meta: { serverName: 'other-server' },
      rawInput: empiricalPayload,
    },
    MAX_TOOL_EVENTS,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: { toolCallId: 'tc-meta-conflict', _meta: { serverName: 'ovsr-peer' } },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real', toolCallMetaById: cache },
    ),
    null,
  );

  // 4b. 外层 params._meta 与缓存或 toolCall._meta / update._meta 冲突均必须拒绝（P1-4）
  upsertToolCallMeta(
    cache,
    {
      toolCallId: 'tc-outer-perm-conflict',
      name: 'call_mcp_tool',
      kind: 'execute',
      _meta: { serverName: 'ovsr-peer' },
      rawInput: empiricalPayload,
    },
    MAX_TOOL_EVENTS,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        _meta: { serverName: 'other-mcp' },
        toolCall: { toolCallId: 'tc-outer-perm-conflict' },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real', toolCallMetaById: cache },
    ),
    null,
    '权限请求外层 params._meta 指向其他服务时必须拒绝',
  );

  upsertToolCallMeta(
    cache,
    {
      toolCallId: 'tc-notif-outer-inner-conflict',
      name: 'call_mcp_tool',
      kind: 'execute',
      _meta: { serverName: 'ovsr-peer' },
      rawInput: empiricalPayload,
    },
    MAX_TOOL_EVENTS,
    { serverName: 'other-mcp' },
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        sessionId: 'sess-real',
        toolCall: { toolCallId: 'tc-notif-outer-inner-conflict' },
        options: allowOpts,
      },
      rule,
      peerServers,
      { expectedSessionId: 'sess-real', toolCallMetaById: cache },
    ),
    null,
    '通知内外层 _meta 服务身份冲突时必须标 conflicted 并拒绝',
  );
});

test('Wave 1.3 ACP 空回仲裁：读轮空回落 failed/empty_output 并保留 warnings 与优先级，合法非空与延后核验场景绝不误伤', async () => {
  // 1. 读轮正常 end_turn 但空正文 / 纯空白 -> failed/empty_output，保留 originalStatus/originalReason 与 permission_denied warnings
  for (const emptyText of ['', '   \n\t  ']) {
    const out = arbitrateAcpOutcome({
      promptWriteState: 'confirmed',
      firstStopCause: null,
      endTurnReceived: true,
      promptStopReason: 'end_turn',
      promptError: null,
      deliveryUnconfirmed: false,
      blockedReason: null,
      stopEvidence: SETTLED_EV,
      reportText: emptyText,
      bindingPatch: { acpSessionId: 's-1' },
      resultExtras: { warnings: ['permission_denied:MCP_Tool_ask_peer'] },
    });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'empty_output');
    assert.equal(out.endTurnReceived, true);
    assert.equal(out.result?.['originalStatus'], 'completed');
    assert.equal(out.result?.['originalReason'], 'end_turn');
    assert.deepEqual(out.result?.['warnings'], ['permission_denied:MCP_Tool_ask_peer']);
  }

  // 2. 纯 ovsr-action 围栏 / 工具前已有正文而末段为空 / deferEmptyOutputCheck=true -> 保持 completed/end_turn
  const fenceOnly = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: '```ovsr-action\n{"action":"complete"}\n```',
    bindingPatch: {},
  });
  assert.equal(fenceOnly.status, 'completed');
  assert.equal(fenceOnly.reason, 'end_turn');

  const preToolBody = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: '工具调用前已输出结论',
    finalSegmentText: '',
    bindingPatch: {},
  });
  assert.equal(preToolBody.status, 'completed');

  const deferredWrite = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: '',
    bindingPatch: {},
    deferEmptyOutputCheck: true,
  });
  assert.equal(deferredWrite.status, 'completed');
  assert.equal(deferredWrite.reason, 'end_turn');
  assert.equal(deferredWrite.deferredEmptyOutputCheck, true);

  // 3. 更高优先级保护：blockedReason、未停稳 stopEvidence、cancelled 均优先于 empty_output
  const blockedEmpty = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'interaction_unavailable',
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'interaction_unavailable',
    stopEvidence: SETTLED_EV,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(blockedEmpty.status, 'blocked');
  assert.equal(blockedEmpty.reason, 'interaction_unavailable');

  const unsettledEmpty = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: { ...SETTLED_EV, residualRisk: 'descendants_unverified' },
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(unsettledEmpty.status, 'unknown');
  assert.equal(unsettledEmpty.reason, 'descendants_unverified');

  const cancelledEmpty = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'cancelled',
    endTurnReceived: false,
    promptStopReason: 'cancelled',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: { ...SETTLED_EV, protocolStop: true },
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(cancelledEmpty.status, 'cancelled');
  assert.equal(cancelledEmpty.reason, 'cancelled');

  // 4. startAcpLifecycle 晚到文本分片在 end_turn 锁存前到达 -> 不误判为空回；读轮空正文 -> failed/empty_output
  const runStreamCase = async (chunks: readonly string[]) => {
    const outStream = new PassThrough();
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          outStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        } else if (msg.method === 'session/new') {
          outStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-late' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          const lines = chunks.map((text) =>
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-late',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
              },
            }),
          );
          lines.push(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
          outStream.write(`${lines.join('\n')}\n`);
        } else if (msg.method === 'session/close') {
          outStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          setImmediate(() => child.exitClean(0));
        }
        cb();
      },
    });
    child = new MockAcpChild(stdin, outStream);
    return await startAcpLifecycle({
      runId: `run-stream-${chunks.length}`,
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'check' }],
    }).wait();
  };

  const lateChunkOut = await runStreamCase(['late-valid-chunk']);
  assert.equal(lateChunkOut.status, 'completed');
  assert.equal(lateChunkOut.reportText, 'late-valid-chunk');

  const emptyReadOut = await runStreamCase([]);
  assert.equal(emptyReadOut.status, 'failed');
  assert.equal(emptyReadOut.reason, 'empty_output');
  assert.equal(emptyReadOut.result?.['originalStatus'], 'completed');
  assert.equal(emptyReadOut.result?.['originalReason'], 'end_turn');
});

test('ACP 纯顶层 ovsr-action 围栏边界：绝不回落原始围栏，保持 completed 与单步/多步既有契约', () => {
  const pureFences = [
    '```ovsr-action\n{"action":"complete"}\n```',
    '~~~ovsr-action\n{"action":"complete"}\n~~~',
    '  ````OVSR-ACTION\n{"action":"complete"}\n````',
  ];

  // 1. 单步纯围栏：selectAcpSummarySource 返回空串，arbitrateAcpOutcome 保 completed 且 summary/preview 均不透出围栏
  for (const fence of pureFences) {
    assert.equal(selectAcpSummarySource(fence), '');
    assert.equal(selectAcpSummarySource(fence, fence), '');
    assert.equal(selectAcpSummarySource(fence, '   \n'), '');

    const out = arbitrateAcpOutcome({
      promptWriteState: 'confirmed',
      firstStopCause: null,
      endTurnReceived: true,
      promptStopReason: 'end_turn',
      promptError: null,
      deliveryUnconfirmed: false,
      blockedReason: null,
      stopEvidence: SETTLED_EV,
      reportText: fence,
      bindingPatch: {},
    });
    assert.equal(out.status, 'completed');
    assert.equal(out.reason, 'end_turn');
    assert.equal(out.reportText, fence);
    assert.equal(out.summary, undefined);
    assert.equal(out.preview, undefined);
  }

  // 2. 单步纯正文不额外设置 preview；多步纯围栏末段回落全文剥离结果
  const plainOut = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: '单步纯正文',
    bindingPatch: {},
  });
  assert.equal(plainOut.summary, '单步纯正文');
  assert.equal(plainOut.preview, undefined);

  const bodyWithFence = '正文结论\n\n```ovsr-action\n{"action":"complete"}\n```';
  assert.equal(selectAcpSummarySource(bodyWithFence, pureFences[0]), '正文结论');
  const bodyWithFenceOut = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: bodyWithFence,
    bindingPatch: {},
  });
  assert.equal(bodyWithFenceOut.summary, '正文结论');
  assert.equal(bodyWithFenceOut.preview, '正文结论');
  assert.equal(bodyWithFenceOut.reportText, bodyWithFence);

  // 3. 工具调用分段落在开围栏与 JSON 正文之间：纯围栏报告绝不泄漏 JSON/闭围栏，混合报告回落前置正文，相邻真实收尾正文仍优先
  const splitPureReport = '```ovsr-action\n{"action":"complete"}\n```';
  const splitPureTail = '{"action":"complete"}\n```';
  assert.equal(selectAcpSummarySource(splitPureReport, splitPureTail), '');
  const splitPureOut = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: SETTLED_EV,
    reportText: splitPureReport,
    finalSegmentText: splitPureTail,
    bindingPatch: {},
  });
  assert.equal(splitPureOut.status, 'completed');
  assert.equal(splitPureOut.reason, 'end_turn');
  assert.equal(splitPureOut.reportText, splitPureReport);
  assert.equal(splitPureOut.summary, undefined);
  assert.equal(splitPureOut.preview, undefined);

  const splitMixedReport = '```ts\nconst a = 1;\n```\n\n```ovsr-action\n{"action":"complete"}\n```';
  assert.equal(selectAcpSummarySource(splitMixedReport, splitPureTail), '```ts\nconst a = 1;\n```');
  assert.equal(selectAcpSummarySource(splitMixedReport, '```'), '```ts\nconst a = 1;\n```');

  const genuineTailReport = '前置进度\n\n最终收尾结论\n\n```ovsr-action\n{"action":"complete"}\n```';
  const genuineTailSegment = '最终收尾结论\n\n```ovsr-action\n{"action":"complete"}\n```';
  assert.equal(selectAcpSummarySource(genuineTailReport, genuineTailSegment), '最终收尾结论');

  // 4. 普通代码块与嵌套示例（四反引号、列表项、4 空格、引用块）完整保留
  const nestedExample = [
    '```ts\nexport const x = 1;\n```',
    '````markdown\n```ovsr-action\n{"action":"complete"}\n```\n````',
    '- 项：\n  ```ovsr-action\n  {"action":"complete"}\n  ```',
    '    ```ovsr-action\n    {"action":"complete"}\n    ```',
    '> ```ovsr-action\n> {"action":"complete"}\n> ```',
  ].join('\n\n');
  assert.equal(selectAcpSummarySource(`${nestedExample}\n\n${pureFences[0]}`), nestedExample);
});

test('Wave 1.2 生命周期：合法 ovsr-peer/ask_peer 仅 allow_once 获准且零诊断；越界目标走 missing_reject_once 强停并附脱敏诊断', async () => {
  const runPermCase = async (target: string) => {
    const out = new PassThrough();
    let permReply: Record<string, unknown> | null = null;
    let child!: MockAcpChild;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: Record<string, unknown> };
          if (!msg.method && msg.id === 777 && msg.result) {
            permReply = msg.result;
            if ((msg.result['outcome'] as { outcome?: string } | undefined)?.outcome === 'selected') {
              out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-wl', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'peer ok' } } } })}\n`);
              out.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })}\n`);
            }
            continue;
          }
          if (msg.method === 'initialize') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-wl' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            out.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: 777,
              method: 'session/request_permission',
              params: {
                sessionId: 's-wl',
                toolCall: {
                  name: 'call_mcp_tool',
                  kind: 'execute',
                  rawInput: {
                    ServerName: 'ovsr-peer',
                    ToolName: 'ask_peer',
                    Arguments: { to: target, question: 'hello' },
                  },
                },
                options: [{ optionId: 'allow-1', kind: 'allow_once' }],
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
    stdin.on('finish', () => child.exitClean(0));
    child = new MockAcpChild(stdin, out);
    const outcome = await startAcpLifecycle({
      runId: `run-wl-${target}`,
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 600,
      mcpServers: [{ name: 'ovsr-peer' }],
      peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['advisor'] },
      spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
      buildPromptBlocks: () => [{ type: 'text', text: 'ask' }],
    }).wait();
    return { outcome, permReply };
  };

  // 合法目标仅含 allow_once -> 获准、零拒收、无 result.interaction
  const ok = await runPermCase('advisor');
  assert.equal(ok.outcome.status, 'completed');
  assert.deepEqual(ok.permReply, { outcome: { outcome: 'selected', optionId: 'allow-1' } });
  assert.equal(ok.outcome.result?.['interaction'], undefined);

  // 越出白名单目标仅含 allow_once -> missing_reject_once 强停并附脱敏诊断
  const bad = await runPermCase('outsider');
  assert.equal(bad.outcome.status, 'blocked');
  assert.equal(bad.outcome.reason, 'interaction_unavailable');
  assert.deepEqual(bad.permReply, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(bad.outcome.result?.['interaction'], {
    consecutiveDenied: 1,
    totalDenied: 1,
    writeDenied: 0,
    lastDeniedTool: 'call_mcp_tool',
    lastDeniedAt: (bad.outcome.result?.['interaction'] as { lastDeniedAt: string }).lastDeniedAt,
    lastDiagnostic: {
      reason: 'missing_reject_once',
      tool: 'call_mcp_tool',
      offeredOptionKinds: ['allow_once'],
    },
  });
});
