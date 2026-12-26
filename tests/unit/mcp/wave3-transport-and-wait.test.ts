// tests/unit/mcp/wave3-transport-and-wait.test.ts — Wave 3 单源 Sidecar 错误编解码、MCP 3 出口收口、stdio 4 MiB/EOF 护栏与 Wait 有限瞬时容错单测

import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  deserializeSidecarError,
  serializeSidecarError,
  tryParseSidecarError,
  type CaseStatusSnapshotPort,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
} from '@ovsr/protocol';
import { IpcClient, createRuntimeLayout } from '@ovsr/platform';
import {
  DeadlineExceededError,
  MAX_STDIO_FRAME_BYTES,
  MAX_STDIO_HEADER_BYTES,
  SidecarLauncher,
  attachStdioTransport,
  createMcpServer,
  createPeerMcpServer,
  isTransientWaitReadError,
  projectErrorToMcpBranch,
  runSubmitWaitOrchestrator,
  runWaitOrchestrator,
  toPublicWaitErrorCode,
  wrapBusinessError,
  type RootsRequestSender,
  type SubmitWaitBackend,
  type WaitQueryBackend,
} from '@ovsr/mcp';
import { createNonWorkerEnv } from '../../support/test-env.ts';

function makeRunSnap(overrides: Partial<RunStatusSnapshotPort> = {}): RunStatusSnapshotPort {
  return {
    runId: 'run-w3-1',
    caseId: 'case-w3-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'fake',
    purpose: 'consult',
    access: 'read',
    instanceId: 'sc-w3',
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: null,
    isUnresolvedUnknown: false,
    stopEvidence: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:01.000Z',
    releasedAt: null,
    ...overrides,
  };
}

function makeCaseSnap(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-w3-1',
    template: 'single',
    projectId: 'proj-w3',
    projectRoot: 'C:/repo',
    title: 'w3 case',
    state: 'running',
    reason: null,
    revision: 1,
    segment: 1,
    remainingRuns: 1,
    currentV: 0,
    currentQ: 0,
    activeRunCount: 1,
    unresolvedRunIds: [],
    exit: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

test('Wave 3.1：sidecar-error 单源编解码透传内部 retryable，不扩公开 14 字段', () => {
  const errRetryable = new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, '单次读超时', {
    reason: 'read_timeout',
    retryable: true,
    details: { extraInternal: 'keep_on_wire', requestId: 'req-w3-1' },
  });
  const wire = serializeSidecarError(errRetryable);
  assert.deepEqual(wire, {
    code: ERROR_CODES.SIDECAR_UNAVAILABLE,
    message: '单次读超时',
    reason: 'read_timeout',
    retryable: true,
    details: { extraInternal: 'keep_on_wire', requestId: 'req-w3-1' },
  });

  const restored = deserializeSidecarError({ ok: false, error: wire });
  assert.equal(restored.code, ERROR_CODES.SIDECAR_UNAVAILABLE);
  assert.equal(restored.message, '单次读超时');
  assert.equal(restored.reason, 'read_timeout');
  assert.equal(restored.retryable, true);
  assert.deepEqual(restored.details, { extraInternal: 'keep_on_wire', requestId: 'req-w3-1' });

  // 兼容旧版未带 retryable 字段的 Sidecar 信封与未知码回退
  const legacy = deserializeSidecarError({
    ok: false,
    error: { code: 'UNKNOWN_LEGACY_CODE', message: 'old sidecar', reason: 'PEER_TIMEOUT' },
  });
  assert.equal(legacy.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(legacy.retryable, false);
  assert.equal(legacy.reason, 'PEER_TIMEOUT');

  assert.equal(tryParseSidecarError({ ok: true, data: {} }), null);

  // 公开 14 字段投影严禁透出 retryable 与内部越界键
  const branch = projectErrorToMcpBranch(restored);
  assert.equal(branch.code, ERROR_CODES.SIDECAR_OFFLINE);
  assert.equal('retryable' in branch, false);
  assert.equal('extraInternal' in branch, false);
});

test('Wave 3.2：MCP 3 出口统一封闭 14 字段、WRITE_UNCERTAIN 公开 reason 统一及 Peer/open_scene 安全 next 裁决', async () => {
  // 1. WRITE_UNCERTAIN 内部保留 aborted 诊断，公开投影强制规范 reason = 'write_uncertain'
  const writeAbortErr = new ContractError(ERROR_CODES.WRITE_UNCERTAIN, '写后取消', {
    reason: 'aborted',
    retryable: false,
    details: { requestId: 'req-wa-1', next: 'retry', leakedKey: 'x' },
  });
  assert.equal(writeAbortErr.reason, 'aborted', '内部 ContractError 保留原始诊断');
  const pubWithReq = projectErrorToMcpBranch(writeAbortErr);
  assert.equal(pubWithReq.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(pubWithReq.reason, 'write_uncertain');
  assert.equal(pubWithReq.requestId, 'req-wa-1');
  assert.equal(pubWithReq.next, 'query_request', '安全裁决优先于 details.next=retry');
  assert.equal('leakedKey' in pubWithReq, false);

  // 2. 无可查 requestId 写操作（hasQueryableRequestId: false）：禁生成 query_request / retry 且禁伪造 requestId
  const pubNoReq = projectErrorToMcpBranch(writeAbortErr, { hasQueryableRequestId: false });
  assert.equal(pubNoReq.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(pubNoReq.reason, 'write_uncertain');
  assert.equal(pubNoReq.requestId, undefined);
  assert.equal(pubNoReq.next, 'query_status');

  // 3. 混合版本旧 Sidecar（INTERNAL_ERROR + reason='PEER_TIMEOUT' + details.next='retry'）-> 安全降级 query_status
  const legacyPeerTimeout = wrapBusinessError(
    new ContractError(ERROR_CODES.INTERNAL_ERROR, 'old peer timeout', {
      reason: 'PEER_TIMEOUT',
      details: { next: 'retry' },
    }),
    { hasQueryableRequestId: false },
  );
  assert.equal(legacyPeerTimeout.structuredContent.ok, false);
  assert.equal(legacyPeerTimeout.structuredContent.error.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(legacyPeerTimeout.structuredContent.error.reason, 'PEER_TIMEOUT');
  assert.equal(legacyPeerTimeout.structuredContent.error.next, 'query_status');

  // 4. 模拟 HTTP 服务对 /v1/peer-ask 写后断连与混合旧版响应：peer-server 不得改写为 PEER_TIMEOUT + next:'retry'
  let mode: 'drop_after_body' | 'legacy_timeout' | 'new_deadline' = 'drop_after_body';
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (mode === 'drop_after_body') {
        req.socket.destroy();
        return;
      }
      if (mode === 'legacy_timeout') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            instanceId: 'sc-peer-w3',
            profile: 'next',
            ipcMajor: IPC_MAJOR,
            error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'old timeout', reason: 'PEER_TIMEOUT' },
          }),
        );
        return;
      }
      res.writeHead(504, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          instanceId: 'sc-peer-w3',
          profile: 'next',
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.DEADLINE_EXCEEDED,
            message: 'new timeout',
            reason: 'PEER_TIMEOUT',
            retryable: false,
          },
        }),
      );
    });
  });

  await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', () => r()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const peerServer = createPeerMcpServer({
      parentRunId: 'run-p',
      token: 'tok-p',
      port: addr.port,
      instanceId: 'sc-peer-w3',
      profile: 'next',
      httpTimeoutMs: 2_000,
    });

    const callAsk = async (id: number) =>
      (await peerServer.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'ask_peer', arguments: { to: 'm2', question: 'check?' } },
      }))!;

    // 4a. 写后断连 -> WRITE_UNCERTAIN 公开投影为 INTERNAL_ERROR / write_uncertain / query_status（绝非 PEER_TIMEOUT / retry）
    const dropResp = await callAsk(1);
    const dropErr = (
      dropResp.result as { structuredContent: { ok: false; error: Record<string, unknown> } }
    ).structuredContent.error;
    assert.equal(dropErr['code'], ERROR_CODES.INTERNAL_ERROR);
    assert.equal(dropErr['reason'], 'write_uncertain');
    assert.equal(dropErr['next'], 'query_status');
    assert.equal(dropErr['requestId'], undefined);

    // 4b. 混合旧版 PEER_TIMEOUT -> query_status
    mode = 'legacy_timeout';
    const oldResp = await callAsk(2);
    const oldErr = (
      oldResp.result as { structuredContent: { ok: false; error: Record<string, unknown> } }
    ).structuredContent.error;
    assert.equal(oldErr['code'], ERROR_CODES.INTERNAL_ERROR);
    assert.equal(oldErr['reason'], 'PEER_TIMEOUT');
    assert.equal(oldErr['next'], 'query_status');

    // 4c. 新版 504 DEADLINE_EXCEEDED -> INTERNAL_ERROR / PEER_TIMEOUT / query_status
    mode = 'new_deadline';
    const newResp = await callAsk(3);
    const newErr = (
      newResp.result as { structuredContent: { ok: false; error: Record<string, unknown> } }
    ).structuredContent.error;
    assert.equal(newErr['code'], ERROR_CODES.INTERNAL_ERROR);
    assert.equal(newErr['reason'], 'PEER_TIMEOUT');
    assert.equal(newErr['next'], 'query_status');

    // 5. open_scene 写后断连 -> INTERNAL_ERROR / write_uncertain / query_status，无伪造 requestId
    mode = 'drop_after_body';
    const launcherStub = {
      ensureSidecar: async () => ({
        host: '127.0.0.1',
        port: addr.port,
        pid: process.pid,
        instanceId: 'sc-peer-w3',
        ipcMajor: IPC_MAJOR,
        profile: 'next' as const,
        version: '5.3.0',
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
    } as unknown as SidecarLauncher;

    const mcp = createMcpServer({ env: createNonWorkerEnv(), launcher: launcherStub });
    const openSceneResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'overseer_open_scene', arguments: { runId: 'run-1' } },
    });
    const sceneErr = (
      openSceneResp?.result as { structuredContent: { ok: false; error: Record<string, unknown> } }
    ).structuredContent.error;
    assert.equal(sceneErr['code'], ERROR_CODES.INTERNAL_ERROR);
    assert.equal(sceneErr['reason'], 'write_uncertain');
    assert.equal(sceneErr['next'], 'query_status');
    assert.equal(sceneErr['requestId'], undefined);

    // 6. -32000 未捕获 ContractError 兜底：输出封闭 14 字段，严禁裸泄 retryable / details
    const baseLayout = createRuntimeLayout({ profile: 'next', rootDir: 'C:/nonexistent' });
    const throwingLayout = { ...baseLayout };
    Object.defineProperty(throwingLayout, 'boardHtmlPath', {
      configurable: true,
      get() {
        throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'boom layout', {
          reason: 'corrupt_layout',
          retryable: true,
          details: { secretInternal: 'must_not_leak', projectId: 'proj-safe' },
        });
      },
    });
    const mcpCatch = createMcpServer({ env: createNonWorkerEnv(), layout: throwingLayout });
    const catchResp = await mcpCatch.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'resources/read',
      params: { uri: throwingLayout.identity.boardResourceUri },
    });
    assert.equal(catchResp?.error?.code, -32000);
    const catchData = catchResp?.error?.data as Record<string, unknown>;
    assert.equal(catchData['code'], ERROR_CODES.SIDECAR_OFFLINE);
    assert.equal(catchData['reason'], 'corrupt_layout');
    assert.equal(catchData['projectId'], 'proj-safe');
    assert.equal(catchData['next'], 'check_sidecar');
    assert.equal('retryable' in catchData, false);
    assert.equal('details' in catchData, false);
    assert.equal('secretInternal' in catchData, false);
  } finally {
    await new Promise<void>((r) => mockServer.close(() => r()));
  }
});

test('Wave 3.3：IpcClient 与 SidecarLauncher 取消迁 CANCELLED，单次 HTTP 读超时保持 SIDECAR_UNAVAILABLE(retryable:true)', async () => {
  const slowServer = http.createServer((_req, _res) => {
    // 刻意不响应以触发客户端单次 HTTP 读超时
  });
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', () => r()));
  const addr = slowServer.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const client = new IpcClient({
      port: addr.port,
      expectedInstanceId: 'sc-to',
      expectedProfile: 'next',
      timeoutMs: 60,
    });

    // 1. 单次只读 HTTP 超时保持 SIDECAR_UNAVAILABLE + retryable: true（绝不误标 DEADLINE_EXCEEDED）
    await assert.rejects(
      () => client.request({ method: 'GET', path: '/v1/health', isWrite: false }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
        err.retryable === true,
    );

    // 2. 写后取消保持 WRITE_UNCERTAIN + reason: 'aborted'（绝不被 CANCELLED 覆盖）
    const writeAc = new AbortController();
    setTimeout(() => writeAc.abort(), 20);
    await assert.rejects(
      () =>
        client.request({
          method: 'POST',
          path: '/v1/call',
          body: { op: 'dispatch' },
          isWrite: true,
          timeoutMs: 2_000,
          signal: writeAc.signal,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.WRITE_UNCERTAIN &&
        err.reason === 'aborted' &&
        err.details?.['aborted'] === true &&
        err.details?.['attempted'] === true,
    );

    // 3. 读请求在途取消 -> CANCELLED + reason: 'aborted'
    const readAc = new AbortController();
    setTimeout(() => readAc.abort(), 20);
    await assert.rejects(
      () =>
        client.request({
          method: 'GET',
          path: '/v1/health',
          isWrite: false,
          timeoutMs: 2_000,
          signal: readAc.signal,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.CANCELLED &&
        err.reason === 'aborted' &&
        err.details?.['aborted'] === true,
    );

    // 4. SidecarLauncher 预取消 -> CANCELLED + reason: 'aborted'
    const launcher = new SidecarLauncher({
      layout: createRuntimeLayout({ profile: 'next', rootDir: 'C:/nonexistent' }),
    });
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => launcher.ensureSidecar(preAc.signal),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.CANCELLED &&
        err.reason === 'aborted' &&
        err.details?.['attempted'] === false,
    );
  } finally {
    slowServer.closeAllConnections?.();
    await new Promise<void>((r) => slowServer.close(() => r()));
  }
});

test('Wave 3.4：stdio-transport 区分输入 EOF 与输出关闭、4 MiB 单帧护栏、合包放行与 handleMessage .catch()', async () => {
  assert.equal(MAX_STDIO_FRAME_BYTES, 4 * 1024 * 1024);
  assert.equal(MAX_STDIO_HEADER_BYTES, 8 * 1024);

  // 1. 输入 EOF：停止读新帧、清理挂起 roots/list 等待者，但允许已受理在途请求完成回包！
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));

    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((r) => {
      releaseInFlight = r;
    });
    let outboundSender: RootsRequestSender | undefined;

    const handle = attachStdioTransport(
      {
        setClientRequestSender(s) {
          outboundSender = s;
        },
        async handleMessage(msg: unknown) {
          const m = msg as { id?: number; method?: string };
          if (m.method === 'slow_write') {
            await inFlightGate;
            return { jsonrpc: '2.0', id: m.id, result: { accepted: true } };
          }
          if (m.method === 'boom_req') {
            throw new Error('handler crashed');
          }
          if (m.method === 'boom_notif') {
            throw new Error('notif crashed');
          }
          return { jsonrpc: '2.0', id: m.id, result: { ok: true } };
        },
      },
      input,
      output,
    );

    // 挂起反向 roots/list 请求
    const pendingRoots = outboundSender!('roots/list', {}, 5_000);
    // 发送慢速已受理请求 + 抛错请求 + 抛错通知，随后立刻关闭输入流（EOF）
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slow_write' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'boom_req' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'boom_notif' })}\n`);
    input.end();

    await assert.rejects(() => pendingRoots, /stdio input ended/);
    releaseInFlight();
    await new Promise((r) => setTimeout(r, 30));

    const lines = outChunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((m) => m['method'] !== 'roots/list');
    const byId = new Map(lines.map((m) => [m['id'], m]));
    assert.deepEqual(byId.get(1)?.['result'], { accepted: true }, '输入 EOF 绝不得丢弃已受理在途请求回包');
    assert.equal((byId.get(2)?.['error'] as { code?: number })?.code, -32603, '带 id 异常须回 -32603');
    assert.equal(lines.length, 2, '通知抛错必须静默收口不发回包');
    handle.close();
  }

  // 2. NDJSON 分片超限仅回单条错误并恢复后续合法帧 + 多合法帧合包总字节超限正常放行
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));

    const handle = attachStdioTransport(
      {
        setClientRequestSender() {},
        async handleMessage(msg: unknown) {
          const m = msg as { id?: number };
          return { jsonrpc: '2.0', id: m.id, result: { ok: true } };
        },
      },
      input,
      output,
      { maxFrameBytes: 128, maxHeaderBytes: 64 },
    );

    // 分片超限（80 + 80 + 40 + \n），应进入 discardingOversizedLine 仅回 1 条 -32600 错误，并正常解析紧随其后的合法帧
    input.write(`{"jsonrpc":"2.0","id":9,"pad":"${'a'.repeat(55)}`);
    input.write('b'.repeat(80));
    input.write(`${'c'.repeat(20)}"}\n${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\n`);

    // 两条各自合法（<128B）但合包总长 >128B 的帧必须全部成功
    const f1 = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping', p: 'x'.repeat(45) });
    const f2 = JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping', p: 'y'.repeat(45) });
    assert.ok(Buffer.byteLength(f1) < 128 && Buffer.byteLength(f2) < 128);
    assert.ok(Buffer.byteLength(`${f1}\n${f2}\n`) > 128);
    input.write(`${f1}\n${f2}\n`);

    await new Promise((r) => setTimeout(r, 30));
    const msgs = outChunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const errors = msgs.filter((m) => m['error']);
    assert.equal(errors.length, 1, '超限单行分片仅允许回单条错误');
    assert.equal((errors[0]?.['error'] as { code?: number })?.code, -32600);
    assert.deepEqual(
      msgs.filter((m) => m['result']).map((m) => m['id']),
      [10, 11, 12],
    );
    handle.close();
  }

  // 3. Content-Length 声明体超限跳过精确字节同步恢复 + 帧头超限立即关闭
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));

    const handle = attachStdioTransport(
      {
        setClientRequestSender() {},
        async handleMessage(msg: unknown) {
          const m = msg as { id?: number };
          return { jsonrpc: '2.0', id: m.id, result: { framed: true } };
        },
      },
      input,
      output,
      { maxFrameBytes: 100, maxHeaderBytes: 64 },
    );

    const oversizedBody = 'z'.repeat(140);
    const validBody = JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'ping' });
    // 分片写入超限 Content-Length 帧，再紧跟合法帧
    input.write(`Content-Length: ${oversizedBody.length}\r\n\r\n${oversizedBody.slice(0, 50)}`);
    input.write(
      `${oversizedBody.slice(50)}Content-Length: ${Buffer.byteLength(validBody)}\r\n\r\n${validBody}`,
    );
    await new Promise((r) => setTimeout(r, 30));

    // 再发送超 64B 帧头且无 \r\n\r\n -> 应触发关闭并停止处理后续帧
    input.write(`Content-Length: 10\r\nX-Pad: ${'h'.repeat(80)}`);
    input.write(`Content-Length: ${Buffer.byteLength(validBody)}\r\n\r\n${validBody}`);
    await new Promise((r) => setTimeout(r, 30));

    const rawOut = outChunks.join('');
    assert.ok(rawOut.includes('"id":20'), '跳过超限 Content-Length 正文后必须同步解析后续合法帧');
    assert.ok(rawOut.includes('帧头超过上限'), '超限 Content-Length 帧头必须报错并关闭');
    handle.close();
  }
});

test('Wave 3.5：wait / submit_wait 原始瞬时错谓词、入口/轮询/终核有限容错与零写重投', async () => {
  // 1. isTransientWaitReadError 严格白名单与排除集
  assert.equal(isTransientWaitReadError(new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'off')), true);
  assert.equal(isTransientWaitReadError(new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, 'timeout', { retryable: true })), true);
  assert.equal(isTransientWaitReadError(new ContractError(ERROR_CODES.INSTANCE_MISMATCH, 'restarted')), true);
  assert.equal(isTransientWaitReadError(new ContractError(ERROR_CODES.INTERNAL_ERROR, 'net blip', { retryable: true })), true);

  for (const nonTransient of [
    new DeadlineExceededError(),
    new ContractError(ERROR_CODES.DEADLINE_EXCEEDED, 'deadline', { retryable: true }),
    new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'bad major', { retryable: true }),
    new ContractError(ERROR_CODES.CANCELLED, 'cancelled', { retryable: true }),
    new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, 'aborted', { reason: 'aborted', retryable: true }),
    new ContractError(ERROR_CODES.NOT_FOUND, 'missing'),
    new ContractError(ERROR_CODES.INVALID_INPUT, 'future', { reason: 'future_segment' }),
    new ContractError(ERROR_CODES.UNSUPPORTED, 'unsupported'),
    new ContractError(ERROR_CODES.INTERNAL_ERROR, 'non-retryable'),
    new Error('plain error'),
  ]) {
    assert.equal(isTransientWaitReadError(nonTransient), false, `严禁容错：${String(nonTransient)}`);
  }
  assert.equal(toPublicWaitErrorCode(new DeadlineExceededError()), ERROR_CODES.INTERNAL_ERROR);

  // 2. 入口锁段 + requestIds 解析瞬时错在 lockedError 前重试 1 次恢复；轮询瞬时错保 pending 不提前满足 any；终核瞬时错补查 1 次恢复
  let lockCalls = 0;
  let reqCalls = 0;
  let runCalls = 0;
  let casePollCalls = 0;

  const resilientBackend: WaitQueryBackend = {
    async queryRequest(requestId): Promise<RequestSnapshotPort | null> {
      reqCalls += 1;
      if (reqCalls === 1) throw new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, 'blip');
      return {
        requestId,
        postId: 1,
        caseId: 'case-req-1',
        segment: 1,
        action: 'start',
        pending: false,
        payload: {},
        receipt: { runId: 'run-from-req', caseId: 'case-req-1', segment: 1 },
        createdAt: '2026-01-01T00:00:00.000Z',
      };
    },
    async queryRunStatus(runId) {
      runCalls += 1;
      if (runCalls === 1) {
        // 轮询第 1 次瞬时失败 -> 必须保持 pending，不得提前满足 mode='any'！
        throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'poll blip');
      }
      if (runCalls === 2) {
        return makeRunSnap({ runId, status: 'completed' });
      }
      if (runCalls === 3) {
        // 终核第 1 次瞬时失败 -> 预算内补查 1 次
        throw new ContractError(ERROR_CODES.INSTANCE_MISMATCH, 'verify blip');
      }
      return makeRunSnap({ runId, status: 'completed' });
    },
    async queryCaseStatus(caseId) {
      lockCalls += 1;
      if (lockCalls === 1) {
        // 入口锁段第 1 次瞬时失败 -> 先于 lockedError 重试 1 次成功
        throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'lock blip');
      }
      if (lockCalls === 2) {
        return makeCaseSnap({ caseId, state: 'running', segment: 1 });
      }
      casePollCalls += 1;
      return makeCaseSnap({ caseId, state: 'running', segment: 1 });
    },
  };

  const waitOut = await runWaitOrchestrator(
    {
      mode: 'any',
      timeoutSec: 5,
      requestIds: ['req-resilient'],
      targets: [{ kind: 'case', caseId: 'case-implicit-lock' }],
    },
    { backend: resilientBackend, pollFallbackMs: 15, transientRetryBackoffMs: 5 },
  );
  assert.equal(reqCalls, 2, 'requestIds 解析瞬时错应重查 1 次成功');
  assert.equal(lockCalls >= 2, true, '隐式锁段瞬时错应先于 lockedError 重查 1 次成功');
  assert.equal(runCalls, 4, '经历轮询瞬时保 pending -> 轮询完成 -> 终核瞬时失败 -> 终核补查成功');
  assert.ok(casePollCalls >= 1);
  const runItem = waitOut.items.find((i) => i.ref === 'run-from-req')!;
  const caseItem = waitOut.items.find((i) => i.ref === 'case-implicit-lock.s1')!;
  assert.equal(runItem.state, 'settled');
  assert.equal(caseItem.state, 'pending', '入口锁段恢复后不应落 error');

  // 3. 确定性错（SIDECAR_PROTOCOL）严禁重试，直接锁存/落 error
  let protoCalls = 0;
  const protoOut = await runWaitOrchestrator(
    { targets: [{ kind: 'case', caseId: 'case-proto' }], mode: 'all', timeoutSec: 1 },
    {
      backend: {
        async queryRequest() {
          return null;
        },
        async queryRunStatus() {
          return null;
        },
        async queryCaseStatus() {
          protoCalls += 1;
          throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'major mismatch');
        },
      },
      transientRetryBackoffMs: 5,
    },
  );
  assert.equal(protoCalls, 1, 'SIDECAR_PROTOCOL 严禁触发瞬时重查');
  assert.equal(protoOut.items[0]?.state, 'error');
  assert.equal(protoOut.items[0]?.errorCode, ERROR_CODES.SIDECAR_OFFLINE);

  // 4. 终核补查仍败 -> 诚实落 error，严禁复用轮询期旧缓存
  let fvCalls = 0;
  const fvOut = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'run-fv-fail' }], mode: 'all', timeoutSec: 1 },
    {
      backend: {
        async queryRequest() {
          return null;
        },
        async queryRunStatus() {
          fvCalls += 1;
          if (fvCalls === 1) return makeRunSnap({ runId: 'run-fv-fail', status: 'completed' });
          throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'still offline');
        },
        async queryCaseStatus() {
          return null;
        },
      },
      transientRetryBackoffMs: 5,
    },
  );
  assert.equal(fvCalls, 3, '终核至多补查 1 次（轮询 1 + 终核初查 1 + 终核补查 1）');
  assert.equal(fvOut.items[0]?.state, 'error', '终核仍败必须诚实落 error，严禁复用旧缓存');

  // 5. submit_wait：写操作严格零自动重投 + 辅助回执查询失败保留已确认提交事实并缺省未核实实时字段
  let submitCalls = 0;
  const writeFailBackend: SubmitWaitBackend = {
    async submitWrite() {
      submitCalls += 1;
      throw new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, 'write blip', { retryable: true });
    },
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      return null;
    },
  };
  await assert.rejects(
    () =>
      runSubmitWaitOrchestrator(
        { requestId: 'req-no-retry-write', brief: 'hi', projectPath: 'C:/repo', timeoutSec: 2 },
        { backend: writeFailBackend, transientRetryBackoffMs: 5 },
      ),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
  );
  assert.equal(submitCalls, 1, '写操作严格零自动重投');

  let auxReqCalls = 0;
  const auxFailBackend: SubmitWaitBackend = {
    async submitWrite() {
      return {
        accepted: true,
        requestId: 'req-aux-fail',
        caseId: 'case-aux-1',
        runId: 'run-aux-1',
        segment: 1,
        revision: 1,
        replayed: false,
      };
    },
    async queryRequest() {
      auxReqCalls += 1;
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'aux req offline');
    },
    async queryRunStatus(runId) {
      return makeRunSnap({ runId, caseId: 'case-aux-1', status: 'completed' });
    },
    async queryCaseStatus() {
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'aux case offline');
    },
  };
  const { output: swOut } = await runSubmitWaitOrchestrator(
    { requestId: 'req-aux-fail', brief: 'hi', projectPath: 'C:/repo', timeoutSec: 2 },
    { backend: auxFailBackend, pollFallbackMs: 10, transientRetryBackoffMs: 5 },
  );
  assert.equal(auxReqCalls, 2, '辅助 queryRequest 瞬时错至多补查 1 次');
  assert.equal(swOut.items[0]?.state, 'settled');
  assert.equal(swOut.receipt?.requestId, 'req-aux-fail');
  assert.equal(swOut.receipt?.runId, 'run-aux-1');
  assert.equal(swOut.receipt?.caseId, 'case-aux-1');
  assert.equal(swOut.receipt?.requestSegment, 1);
  assert.equal(swOut.receipt?.requestWaitId, 'case-aux-1.s1');
  assert.equal(swOut.receipt?.segment, undefined, '未核实实时 Case 段号必须缺省');
  assert.equal(swOut.receipt?.state, undefined, '未核实实时 Case 状态必须缺省');
  assert.equal(swOut.receipt?.revision, undefined, '未核实实时 revision 必须缺省');
});
