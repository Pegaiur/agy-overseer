// tests/unit/drivers/p1-hardening-regressions.test.ts — P1-1/2/3/4/9/10 驱动层定向回归测试

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  createAcpActivityController,
  createAcpPermissionTracker,
  dispatchAcpSessionNotification,
  shouldResetAcpPermissionDenials,
} from '../../../packages/drivers/src/acp-activity.ts';
import { evaluateAcpPermissionRequest } from '../../../packages/drivers/src/acp-permission.ts';
import { startAcpLifecycle } from '../../../packages/drivers/src/acp-lifecycle.ts';
import {
  archiveCodexThread,
  reconcileCodexRun,
} from '../../../packages/drivers/src/codex-gpt.ts';
import {
  checkRunArchiveAnchorPure,
  isValidArchiveRunId,
  resolveAnchoredRunArchiveDirReadOnly,
} from '../../../packages/drivers/src/run-archive-path.ts';
import { loadFrozenChangesSections } from '../../../packages/drivers/src/source-context-helpers.ts';
import { readBoundedFileBytesSync } from '../../../packages/drivers/src/worktree-git-exec.ts';
import { createWorktreeManager } from '../../../packages/drivers/src/worktrees.ts';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class MockChild extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly pid = 42420;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  constructor(stdin: Writable, stdout: PassThrough) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = new PassThrough();
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.exitWith(0));
    return true;
  }

  exitWith(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

test('P1-1：未知孤儿 tool_call_update(completed) 不得清零连续拒绝计数，先登记后更新可清零', () => {
  const emptyMeta = new Map();
  assert.equal(
    shouldResetAcpPermissionDenials('tool_call_update', { toolCallId: 'ghost', status: 'completed' }, emptyMeta),
    false,
  );
  assert.equal(
    shouldResetAcpPermissionDenials('tool_call', { toolCallId: 't1', name: 'read_file', status: 'completed' }, emptyMeta),
    false,
  );
  assert.equal(
    shouldResetAcpPermissionDenials('tool_call_update', { toolCallId: 'ghost', name: 'read_file', status: 'completed' }, emptyMeta),
    true,
  );
  assert.equal(
    shouldResetAcpPermissionDenials('tool_call_update', { toolCallId: 'ghost', status: 'completed' }),
    true,
  );

  const tracker = createAcpPermissionTracker({ maxDenials: 5, maxTotalDenials: 15 });
  const metaMap = new Map();
  const baseEv = evaluateAcpPermissionRequest({
    params: { sessionId: 's1', toolCall: { name: 'exec' }, options: [{ optionId: 'deny', kind: 'reject_once' }] },
    sessionId: 's1',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    toolCallMetaById: metaMap,
    tracker,
  });
  assert.equal(baseEv.action, 'reject_once');
  assert.equal(tracker.consecutiveDenials, 1);

  const makeCtx = (update: Record<string, unknown>) => ({
    msg: { jsonrpc: '2.0' as const, method: 'session/update' as const, params: { sessionId: 's1', update } },
    expectedSessionId: 's1',
    promptAcceptingUpdates: true,
    activity: createAcpActivityController({ now: () => Date.now() }),
    toolEvents: [],
    toolCallMetaById: metaMap,
    permissionTracker: tracker,
    onConfigUpdate: () => {},
    onToolCallBoundary: () => {},
    onTextChunk: () => {},
  });

  // 孤儿 update 不得清零连续拒绝，但处理后仍须登记进 metaMap
  dispatchAcpSessionNotification(makeCtx({ sessionUpdate: 'tool_call_update', toolCallId: 't-orphan', status: 'completed' }));
  assert.equal(tracker.consecutiveDenials, 1);
  assert.equal(metaMap.has('t-orphan'), true);

  // 先登记 tool_call 再发 tool_call_update(completed) 才能清零连续计数（保留总计数）
  dispatchAcpSessionNotification(makeCtx({ sessionUpdate: 'tool_call', toolCallId: 't-real', status: 'in_progress' }));
  dispatchAcpSessionNotification(makeCtx({ sessionUpdate: 'tool_call_update', toolCallId: 't-real', status: 'completed' }));
  assert.equal(tracker.consecutiveDenials, 0);
  assert.equal(tracker.totalDenials, 1);
});

test('P1-2：停机阶段优先拦截（不放行白名单且零记账）+ _meta 结构化工具名诊断', () => {
  const tracker = createAcpPermissionTracker({ maxDenials: 5, maxTotalDenials: 15 });
  const stoppedRes = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's1',
      toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'expert', question: 'q' } } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    },
    sessionId: 's1',
    promptWriteState: 'confirmed',
    firstStopCause: 'cancelled',
    peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', allowedTargets: ['expert'] },
    injectedMcpServers: [{ name: 'ovsr-peer' }],
    tracker,
  });
  assert.equal(stoppedRes.action, 'cancel_and_stop');
  if (stoppedRes.action === 'cancel_and_stop') assert.equal(stoppedRes.limitExceeded, false);
  assert.equal(tracker.totalDenials, 0);
  assert.equal(tracker.consecutiveDenials, 0);
  assert.equal(tracker.warnings.length, 0);
  assert.equal(tracker.breaker?.snapshot().totalDenied, 0);

  // params._meta 携带结构化 write_file 时，诊断告警与 writeDenied 均准确识别
  const metaTracker = createAcpPermissionTracker({ maxDenials: 5, maxTotalDenials: 15 });
  const metaRes = evaluateAcpPermissionRequest({
    params: {
      sessionId: 's1',
      toolCall: { toolCallId: 'tm1' },
      _meta: { name: 'write_file' },
      options: [],
    },
    sessionId: 's1',
    promptWriteState: 'confirmed',
    firstStopCause: null,
    tracker: metaTracker,
  });
  assert.equal(metaRes.action, 'cancel_and_stop');
  assert.equal(metaTracker.warnings.includes('permission_denied:write_file'), true);
  assert.equal(metaTracker.writeDenied, 1);
  assert.equal(metaTracker.totalDenials, 1);
});

test('P1-3：写确认后立即 EOF 跳过 onStarted 时不带 deliveredReplyPostIds；onFinalCleanup 异常记录 final_cleanup_failed', async () => {
  // 1. 写确认后 EOF（无终帧，跳过 onStarted）
  const out1 = new PassThrough();
  let child1!: MockChild;
  let startedCalled = false;
  const in1 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        cb();
      } else if (msg.method === 'session/new') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-eof' } })}\n`);
        cb();
      } else if (msg.method === 'session/prompt') {
        cb();
        child1.exitWith(1);
      } else {
        cb();
      }
    },
  });
  child1 = new MockChild(in1, out1);
  const o1 = await startAcpLifecycle({
    runId: 'p1-3-eof',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 500,
    pendingDeliveryMeta: { deliveredReplyPostIds: [42] },
    hooks: { onStarted: () => { startedCalled = true; } },
    spawnProcess: () => child1 as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  }).wait();
  assert.equal(startedCalled, false);
  assert.equal('deliveredReplyPostIds' in (o1.bindingPatch ?? {}), false);

  // 2. onFinalCleanup 抛错 -> 不 reject，保留原状态并在 warnings 披露 final_cleanup_failed
  const out2 = new PassThrough();
  let child2!: MockChild;
  const in2 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/new') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-clean' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-clean', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } })}\n`);
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        setImmediate(() => child2.exitWith(0));
      }
      cb();
    },
  });
  child2 = new MockChild(in2, out2);
  const o2 = await startAcpLifecycle({
    runId: 'p1-3-cleanup',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 500,
    pendingDeliveryMeta: { deliveredReplyPostIds: [42] },
    onFinalCleanup: () => { throw new Error('secret/path/boom'); },
    spawnProcess: () => child2 as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  }).wait();
  assert.equal(o2.status, 'completed');
  assert.deepEqual(o2.bindingPatch?.['deliveredReplyPostIds'], [42]);
  const warnings = (o2.result?.['warnings'] ?? []) as string[];
  assert.equal(warnings.includes('final_cleanup_failed'), true);
  assert.equal(warnings.some((w) => w.includes('secret/path')), false);
});

test('P1-4：reconcileCodexRun 与 archiveCodexThread 复用 resolveExe 超时/中止/异常守卫', async () => {
  const run = { runId: 'r-codex-1', binding: { threadId: 'thr-1' } };
  const map = new Map();

  const recTimeout = await reconcileCodexRun(run, {
    singleFlightMap: map,
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: true, aborted: false });
      return null;
    },
  });
  assert.equal(recTimeout.observedStatus, 'timeout');

  const recAbort = await reconcileCodexRun(run, {
    singleFlightMap: map,
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: false, aborted: true });
      return null;
    },
  });
  assert.equal(recAbort.observedStatus, 'ABORTED');

  const archTimeout = await archiveCodexThread('thr-1', {
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: true, aborted: false });
      return null;
    },
  });
  assert.equal(archTimeout.ok, false);
  assert.equal(archTimeout.reason, 'ETIMEDOUT');

  const archAbort = await archiveCodexThread('thr-1', {
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: false, aborted: true });
      return null;
    },
  });
  assert.equal(archAbort.ok, false);
  assert.equal(archAbort.reason, 'ABORTED');

  const archThrow = await archiveCodexThread('thr-1', {
    resolveExe: () => { throw new Error('fs broken'); },
  });
  assert.equal(archThrow.ok, false);
  assert.equal(archThrow.reason, 'codex_probe_failed');
});

test('P1-9 & P1-10：有界读、removeWorktree 返回 GitExecResult、纯锚定拒绝控制字符与悬空 diff.patch 拦截', async () => {
  const dir = mkTempDir('ovsr-p1-archive-');
  try {
    // 1. readBoundedFileBytesSync 严格有界
    const bigFile = path.join(dir, 'big.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(64, 0x41));
    const bounded = readBoundedFileBytesSync(bigFile, 10);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.bytes.length, 10);

    const smallFile = path.join(dir, 'small.bin');
    fs.writeFileSync(smallFile, Buffer.from('abc'));
    const smallRes = readBoundedFileBytesSync(smallFile, 10);
    assert.equal(smallRes.truncated, false);
    assert.equal(smallRes.bytes.toString('utf8'), 'abc');

    // 2. removeWorktree 返回 GitExecResult
    const mgr = createWorktreeManager({
      baseTempDir: path.join(dir, 'wt'),
      resolveExe: () => 'git',
      execGit: async () => ({ ok: false, stdout: '', stderr: 'busy', exitCode: 12 }),
    });
    const rmRes = await mgr.removeWorktree({ repoCwd: dir, worktreePath: path.join(dir, 'missing') });
    assert.equal(rmRes.ok, false);
    assert.equal(rmRes.exitCode, 12);

    // 3. runId 纯校验拒控制字符与首尾空白，只读锚定不 mkdir
    assert.equal(isValidArchiveRunId('run\n1'), false);
    assert.equal(isValidArchiveRunId('run\x7f1'), false);
    assert.equal(isValidArchiveRunId(' run-1'), false);
    assert.equal(isValidArchiveRunId('run-safe_1'), true);
    assert.equal(
      checkRunArchiveAnchorPure({ realRunsDir: path.join(dir, 'runs'), runId: '../escape', platform: 'win32' }).ok,
      false,
    );
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const ro = resolveAnchoredRunArchiveDirReadOnly(runsDir, 'not-created-yet', process.platform);
    assert.equal(ro.ok, true);
    assert.equal(fs.existsSync(path.join(runsDir, 'not-created-yet')), false);

    // 4. 悬空 diff.patch 符号链接拦截（若平台允许建 symlink）
    const runDir = path.join(runsDir, 'r-symlink');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'files.json'),
      JSON.stringify({ changed: [], added: [], deleted: [], outOfScope: [], addedFiles: [] }),
    );
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(dir, 'non-existent-target.patch'), path.join(runDir, 'diff.patch'), 'file');
      symlinkCreated = true;
    } catch {
      // 无 symlink 权限环境跳过该子断言
    }
    if (symlinkCreated) {
      const loaded = loadFrozenChangesSections({ runsDir, runId: 'r-symlink', platform: process.platform });
      assert.equal(loaded.ok, false);
      if (!loaded.ok) assert.equal(loaded.reason, 'changes_archive_escape');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
