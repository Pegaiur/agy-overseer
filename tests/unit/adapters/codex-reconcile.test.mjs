// Codex GPT 对账/超时/归档单测：活跃续命、静默探活、断线快败、跨截止与完成事件竞态、reconcileRun、archiveCodexThread 与关闭未核实升格。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { archiveCodexThread, createCodexGpt, findTargetTurn } from '../../../src/adapters/codex-gpt.mjs';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder } from '../../support/fakes/acp-proc.mjs';
import { createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';

test('findTargetTurn 与活跃度驱动超时：活跃续命、噪声不续命、硬上限兜底与断线 1× roConn 快败', async (t) => {
  const activeTurn = findTargetTurn([{ id: 't1', status: 'completed' }, { id: 't2', status: 'inProgress' }], 't2');
  assert.deepEqual(activeTurn, { id: 't2', status: 'inProgress' });
  assert.equal(findTargetTurn([{ id: 't1', status: 'completed' }], 'missing'), null);

  const tmpDir = withTempDir(t, 'ovsr-codex-activity-');
  let activeProbes = 0;
  const activeOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 60,
    maxSilentProbes: 1,
    maxRunMs: 1_000,
    rpcTimeoutMs: 500,
    connect: () => createCodexRpcMock({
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
    }, { threadId: 't-act' }),
  }).start({
    runId: 'run-act-alive',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '活跃续命', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(activeOut.status, 'completed');
  assert.equal(activeProbes, 0);

  let silentReadCount = 0;
  const silentOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 40,
    maxSilentProbes: 1,
    maxRunMs: 1_000,
    rpcTimeoutMs: 500,
    connect: () => createCodexRpcMock({
      'thread/read': (params) => {
        if (params.includeTurns === true) {
          silentReadCount += 1;
          return { thread: { id: 't-silent', turns: [{ id: 'turn-silent', status: 'inProgress', items: [] }] } };
        }
        return { thread: { id: 't-silent', status: 'idle' } };
      },
      'turn/start': (_params, { emit }) => {
        setTimeout(() => {
          emit('item/agentMessage/delta', { turnId: 'other-turn', delta: 'noise' });
          emit('item/agentMessage/delta', { threadId: 'other-thread', delta: 'noise' });
        }, 20);
        return { turn: { id: 'turn-silent' } };
      },
    }, { threadId: 't-silent' }),
  }).start({
    runId: 'run-silent-timeout',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '静默超时', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(silentOut.status, 'unknown');
  assert.equal(silentOut.reason, 'turn_timeout');
  assert.equal(silentReadCount, 2);

  let hardReads = 0;
  const hardOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 500,
    maxSilentProbes: 1,
    maxRunMs: 70,
    rpcTimeoutMs: 500,
    connect: () => createCodexRpcMock({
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
    }, { threadId: 't-hard' }),
  }).start({
    runId: 'run-hard-deadline',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '硬上限', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(hardOut.status, 'unknown');
  assert.equal(hardOut.reason, 'turn_timeout');
  assert.equal(hardReads, 1);

  let connectCalls = 0;
  let roReads = 0;
  let roConnRef = null;
  const startedAt = Date.now();
  const dropOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 5_000,
    maxSilentProbes: 3,
    maxRunMs: 10_000,
    rpcTimeoutMs: 500,
    connect: () => {
      connectCalls += 1;
      if (connectCalls === 1) {
        return createCodexRpcMock({
          'turn/start': (_params, { disconnect }) => {
            setTimeout(() => disconnect('exit=1'), 15);
            return { turn: { id: 'turn-drop' } };
          },
        }, { threadId: 't-drop' });
      }
      roConnRef = createCodexRpcMock({
        initialize: {},
        'thread/read': (params) => {
          roReads += 1;
          assert.equal(params.includeTurns, true);
          return { thread: { id: 't-drop', turns: [{ id: 'turn-drop', status: 'inProgress', items: [] }] } };
        },
      }, { useDefaults: false, onUnexpected: (method) => { throw new Error('roConn 不应调用 ' + method); } });
      return roConnRef;
    },
  }).start({
    runId: 'run-drop',
    runsDir: path.join(tmpDir, 'runs'),
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '断线快败', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(dropOut.status, 'unknown');
  assert.equal(dropOut.reason, 'connection_lost');
  assert.equal(connectCalls, 2);
  assert.equal(roReads, 1);
  assert.equal(roConnRef.sentRequests.find((r) => r.method === 'initialize')?.params?.clientInfo?.version, OVERSEER_VERSION);
  assert.ok(roConnRef.closeCalls >= 1);
  assert.ok(Date.now() - startedAt < 1_000);
});

test('silentProbe 与 hardDeadlineAt 跨截止复用单次探活结果，及与缺正文 turn/completed 的竞态收敛', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-probe-race-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  // 1) 跨硬截止仍为 inProgress -> 复用当次结果落 turn_timeout，不重复发 RPC
  let now1 = 1_000;
  let started1 = false;
  let reads1 = 0;
  const out1 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    clock: () => now1,
    idleProbeMs: 10,
    maxSilentProbes: 3,
    maxRunMs: 100,
    connect: () => createCodexRpcMock({
      'turn/start': () => { started1 = true; setTimeout(() => { now1 = 1_050; }, 5); return { turn: { id: 't-cross-1' } }; },
      'thread/read': () => {
        if (!started1) return { thread: { id: 'th-cross', status: 'idle' } };
        reads1 += 1;
        now1 = 1_200;
        return { thread: { id: 'th-cross', status: 'active', turns: [{ id: 't-cross-1', status: 'inProgress', items: [] }] } };
      },
    }, { threadId: 'th-cross' }),
  }).start({ runId: 'run-cross-1', runsDir, project: { projectId: 'dev', root: tmpDir }, input: { purpose: 'research', prompt: '跨截止探活' } }, createAcpRecorder().ctx).done;
  assert.equal(out1.status, 'unknown');
  assert.equal(out1.reason, 'turn_timeout');
  assert.equal(reads1, 1);

  // 2) 跨硬截止但已确认终态 -> completed，仅 1 次 thread/read
  let now2 = 2_000;
  let started2 = false;
  let reads2 = 0;
  const out2 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    clock: () => now2,
    idleProbeMs: 10,
    maxSilentProbes: 3,
    maxRunMs: 100,
    connect: () => createCodexRpcMock({
      'turn/start': () => { started2 = true; setTimeout(() => { now2 = 2_050; }, 5); return { turn: { id: 't-cross-2' } }; },
      'thread/read': () => {
        if (!started2) return { thread: { id: 'th-cross-done', status: 'idle' } };
        reads2 += 1;
        now2 = 2_500;
        return { thread: { id: 'th-cross-done', status: 'idle', turns: [{ id: 't-cross-2', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '探活已确认完成' }] }] } };
      },
    }, { threadId: 'th-cross-done' }),
  }).start({ runId: 'run-cross-2', runsDir, project: { projectId: 'dev', root: tmpDir }, input: { purpose: 'research', prompt: '跨截止终态' } }, createAcpRecorder().ctx).done;
  assert.equal(out2.status, 'completed');
  assert.equal(reads2, 1);

  // 3) 探活与硬截止补读在途期间收到缺正文 turn/completed -> 复用当次终稿且零二次 RPC
  for (const tc of [
    { runId: 'run-race-probe', threadId: 'th-race-probe', turnId: 't-race-1', idleProbeMs: 10, maxRunMs: 100, text: '探活交叉到达的完整终稿' },
    { runId: 'run-race-deadline', threadId: 'th-race-deadline', turnId: 't-race-2', idleProbeMs: 500, maxRunMs: 15, text: '硬截止补读复用的完整终稿' },
  ]) {
    let now = 3_000;
    let started = false;
    let reads = 0;
    const out = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      clock: () => now,
      idleProbeMs: tc.idleProbeMs,
      maxSilentProbes: 3,
      maxRunMs: tc.maxRunMs,
      connect: () => createCodexRpcMock({
        'turn/start': () => { started = true; setTimeout(() => { now = 3_030; }, 5); return { turn: { id: tc.turnId } }; },
        'thread/read': (_params, { emit }) => {
          if (!started) return { thread: { id: tc.threadId, status: 'idle' } };
          reads += 1;
          if (reads >= 2) throw new Error('SECOND_THREAD_READ_MUST_NOT_BE_CALLED');
          emit('turn/completed', { threadId: tc.threadId, turnId: tc.turnId, turn: { id: tc.turnId, status: 'completed', items: [] } });
          return { thread: { id: tc.threadId, status: 'idle', turns: [{ id: tc.turnId, status: 'completed', items: [{ id: 'm', type: 'agentMessage', phase: 'final_answer', text: tc.text }] }] } };
        },
      }, { threadId: tc.threadId }),
    }).start({ runId: tc.runId, runsDir, project: { projectId: 'dev', root: tmpDir }, input: { purpose: 'research', prompt: '竞态' } }, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'completed', tc.runId);
    assert.equal(reads, 1, tc.runId);
    assert.equal(fs.readFileSync(out.result.reportPath, 'utf8'), tc.text, tc.runId);
  }

  // 4) 滞后 inProgress 不覆盖已确认终态 -> 继续补读拿到终稿
  let nowLag = 4_000;
  let startedLag = false;
  let lagReads = 0;
  const lagOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    clock: () => nowLag,
    idleProbeMs: 10,
    maxSilentProbes: 3,
    maxRunMs: 100,
    connect: () => createCodexRpcMock({
      'turn/start': () => { startedLag = true; setTimeout(() => { nowLag = 4_030; }, 5); return { turn: { id: 't-lag' } }; },
      'thread/read': (_params, { emit }) => {
        if (!startedLag) return { thread: { id: 'th-lag', status: 'idle' } };
        lagReads += 1;
        if (lagReads === 1) {
          emit('turn/completed', { threadId: 'th-lag', turnId: 't-lag', turn: { id: 't-lag', status: 'completed', items: [] } });
          return { thread: { id: 'th-lag', status: 'active', turns: [{ id: 't-lag', status: 'inProgress', items: [] }] } };
        }
        return { thread: { id: 'th-lag', status: 'idle', turns: [{ id: 't-lag', status: 'completed', items: [{ id: 'm', type: 'agentMessage', phase: 'final_answer', text: '补读确认后的终稿' }] }] } };
      },
    }, { threadId: 'th-lag' }),
  }).start({ runId: 'run-lag', runsDir, project: { projectId: 'dev', root: tmpDir }, input: { purpose: 'research', prompt: '滞后探活' } }, createAcpRecorder().ctx).done;
  assert.equal(lagOut.status, 'completed');
  assert.equal(lagReads, 2);
  assert.equal(fs.readFileSync(lagOut.result.reportPath, 'utf8'), '补读确认后的终稿');
});

test('reconcileRun：只读 thread/read 不 resume、4096 字节 UTF-8 截断、turn_unbound、inProgress 与超时预算', async () => {
  const longChinese = '这是一段用于测试字节上限截断的中文回复内容。'.repeat(120);
  assert.ok(Buffer.byteLength(longChinese, 'utf8') > 4096);
  let conn1;
  const rec1 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn1 = createCodexRpcMock({
        initialize: {},
        'thread/read': (params) => {
          assert.equal(params.threadId, 'th-rec-1');
          assert.equal(params.includeTurns, true);
          return { thread: { id: 'th-rec-1', status: 'idle', turns: [{ id: 'turn-rec-1', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: longChinese }] }] } };
        },
      }, { useDefaults: false, onUnexpected: (method) => { throw new Error('reconcileRun 严禁调用 ' + method); } });
      return conn1;
    },
  }).reconcileRun({ runId: 'run-rec-1', project: { projectId: 'dev', root: 'W:\\dev' }, threadId: 'th-rec-1', turnId: 'turn-rec-1', timeoutMs: 2_000 });
  assert.equal(rec1.runId, 'run-rec-1');
  assert.equal(rec1.threadId, 'th-rec-1');
  assert.equal(rec1.turnId, 'turn-rec-1');
  assert.equal(rec1.observedStatus, 'completed');
  assert.equal(rec1.hasFinalReply, true);
  assert.equal(rec1.replyTruncated, true);
  assert.ok(Buffer.byteLength(rec1.replyExcerpt, 'utf8') <= 4096);
  assert.ok(!rec1.replyExcerpt.includes('\uFFFD'));
  assert.ok(rec1.preview.length > 0);
  assert.equal(conn1.sentRequests.find((r) => r.method === 'initialize')?.params?.clientInfo?.version, OVERSEER_VERSION);
  assert.equal(conn1.sentRequests.some((r) => r.method === 'thread/resume'), false);
  assert.ok(conn1.closeCalls >= 1);

  let conn2;
  const rec2 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn2 = createCodexRpcMock({
        initialize: {},
        'thread/read': { thread: { id: 'th-rec-2', status: 'idle', turns: [{ id: 't-old', status: 'completed', items: [] }, { id: 't-latest', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '最新一轮结论' }] }] } },
      }, { useDefaults: false });
      return conn2;
    },
  }).reconcileRun({ runId: 'run-rec-2', project: { projectId: 'dev', root: 'W:\\dev' }, threadId: 'th-rec-2', turnId: null });
  assert.equal(rec2.runId, 'run-rec-2');
  assert.equal(rec2.threadId, 'th-rec-2');
  assert.equal(rec2.turnId, null);
  assert.equal(rec2.observedStatus, 'turn_unbound');
  assert.equal(rec2.hasFinalReply, false);
  assert.ok(rec2.message.includes('idle') && rec2.message.includes('t-latest') && rec2.message.includes('最新一轮结论'));
  assert.ok(conn2.closeCalls >= 1);

  const rec3 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/read': { thread: { id: 'th-rec-3', status: 'active', turns: [{ id: 'turn-running', status: 'inProgress', items: [] }] } },
    }, { useDefaults: false }),
  }).reconcileRun({ runId: 'run-rec-3', project: { projectId: 'dev', root: 'W:\\dev' }, threadId: 'th-rec-3', turnId: 'turn-running' });
  assert.equal(rec3.observedStatus, 'inProgress');
  assert.equal(rec3.hasFinalReply, false);
  assert.equal(rec3.replyExcerpt, '');
  assert.equal(rec3.replyTruncated, false);

  let conn4;
  const startedAt = Date.now();
  const rec4 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      conn4 = createCodexRpcMock({ initialize: {}, 'thread/read': () => new Promise(() => {}) }, { useDefaults: false });
      return conn4;
    },
  }).reconcileRun({ runId: 'run-rec-timeout', project: { projectId: 'dev', root: 'W:\\dev' }, threadId: 'th-rec-4', turnId: 'turn-4', timeoutMs: 80 });
  assert.equal(rec4.observedStatus, 'timeout');
  assert.equal(rec4.hasFinalReply, false);
  assert.ok(Date.now() - startedAt < 1_000);
  assert.ok(conn4.closeCalls >= 1);
});

test('主连接与补读只读连接关闭退出未核实均升格 unknown / process_exit_unverified', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-close-unver-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  const rec1 = createAcpRecorder();
  const outMain = await createCodexGpt({
    resolveExe: async () => 'codex.exe',
    connect: () => createCodexRpcMock({
      'thread/name/set': new Error('name_set_denied'),
    }, {
      threadId: 'thread-close-fail',
      turnId: 'turn-close-fail-1',
      completeTurn: true,
      finalText: '需人类拍板。\n```salon-signal\n{"action":"ask_human","message":"请确认","question":"是否同意？"}\n```',
      close: async () => ({ ok: false, exited: false, reason: 'process_exit_unverified', message: '终止进程后超时未确认退出' }),
    }),
  }).start({
    runId: 'run-close-fail',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '关闭测试', prompt: 'ignored' },
    rawPrompt: 'RAW_CLOSE_TEST',
  }, rec1.ctx).done;
  assert.equal(outMain.status, 'unknown');
  assert.equal(outMain.reason, 'process_exit_unverified');
  assert.ok(outMain.result.warnings.includes('process_exit_unverified'));
  assert.ok(outMain.result.warnings.includes('thread_name_set_failed'));
  assert.ok(rec1.progresses.some((n) => n.kind === 'notice' && String(n.message).includes('thread/name/set')));

  let connSeq = 0;
  const outRo = await createCodexGpt({
    resolveExe: async () => 'codex.exe',
    connect: () => {
      connSeq += 1;
      if (connSeq === 1) {
        return createCodexRpcMock({
          'turn/start': (_params, { disconnect }) => {
            queueMicrotask(() => disconnect('eof'));
            return { turn: { id: 'turn-ro-close-1' } };
          },
        }, { threadId: 'thread-ro-close-fail', close: async () => ({ ok: true, exited: true }) });
      }
      return createCodexRpcMock({
        initialize: {},
        'thread/read': {
          thread: {
            id: 'thread-ro-close-fail',
            status: 'idle',
            turns: [{ id: 'turn-ro-close-1', status: 'completed', items: [{ id: 'm-ro', type: 'agentMessage', phase: 'final_answer', text: '补读成功' }] }],
          },
        },
      }, {
        useDefaults: false,
        onUnexpected: (method) => { throw new Error('unexpected ro rpc ' + method); },
        close: async () => ({ ok: false, exited: false, reason: 'process_exit_unverified', message: '补读只读 app-server 进程退出未核实' }),
      });
    },
  }).start({
    runId: 'run-ro-close-fail',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: '补读退出核实', prompt: 'ignored' },
    rawPrompt: 'RAW_RO_CLOSE_TEST',
  }, createAcpRecorder().ctx).done;
  assert.equal(connSeq, 2);
  assert.equal(outRo.status, 'unknown');
  assert.equal(outRo.reason, 'process_exit_unverified');
  assert.ok(outRo.result.warnings.includes('process_exit_unverified'));
});

test('archiveCodexThread：成功、脱敏失败、空 threadId、适配器方法与关闭总预算封口', async () => {
  let notified = [];
  let approvalDecision = null;
  let connOk = null;
  const okRes = await archiveCodexThread('th-archive-ok-1', {
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connOk = createCodexRpcMock({
        initialize: (params) => { assert.equal(params.capabilities?.experimentalApi, true); return {}; },
        'thread/archive': async (params, { serverRequest }) => {
          assert.deepEqual(params, { threadId: 'th-archive-ok-1' });
          approvalDecision = await serverRequest('item/commandExecution/requestApproval', {});
          return {};
        },
      }, { useDefaults: false });
      connOk.notify = (m) => notified.push(m);
      return connOk;
    },
  });
  assert.deepEqual(okRes, { ok: true });
  assert.deepEqual(notified, ['initialized']);
  assert.equal(approvalDecision.error?.code, -32000);
  assert.match(approvalDecision.error?.message, /interaction_unavailable/);
  assert.equal(connOk.closeCalls, 1);

  let connErr = null;
  const errRes = await archiveCodexThread('th-archive-fail-1', {
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      const archiveErr = new Error('archive denied Bearer SECRET_TOKEN_12345678 sk-secretkey999999999999');
      archiveErr.rpcError = { code: -32600, message: archiveErr.message };
      connErr = createCodexRpcMock({ initialize: {}, 'thread/archive': archiveErr }, { useDefaults: false });
      return connErr;
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.includes('SECRET_TOKEN_12345678'), false);
  assert.equal(errRes.error.includes('sk-secretkey999999999999'), false);
  assert.match(errRes.error, /\[REDACTED/);
  assert.equal(connErr.closeCalls, 1);

  let connSlow = null;
  const timeoutRes = await archiveCodexThread('th-archive-timeout-1', {
    timeoutMs: 40,
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connSlow = createCodexRpcMock({ initialize: {}, 'thread/archive': () => new Promise(() => {}) }, { useDefaults: false });
      return connSlow;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /超时/);
  assert.equal(connSlow.closeCalls, 1);

  let spawnedEmpty = 0;
  const emptyRes = await archiveCodexThread('   ', { connect: () => { spawnedEmpty += 1; return createCodexRpcMock({}, { useDefaults: false }); } });
  assert.equal(emptyRes.ok, false);
  assert.equal(spawnedEmpty, 0);

  let viaAdapterCalls = 0;
  const gptAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ initialize: {}, 'thread/archive': () => { viaAdapterCalls += 1; return {}; } }, { useDefaults: false }),
  });
  assert.deepEqual(await gptAdapter.archiveThread('th-via-adapter'), { ok: true });
  assert.equal(viaAdapterCalls, 1);

  // close 失败脱敏告警
  const closeFailRes = await archiveCodexThread('th-arch-close-fail', {
    timeoutMs: 400,
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ initialize: {}, 'thread/archive': {} }, {
      useDefaults: false,
      close: async () => ({ ok: false, exited: false, reason: 'process_exit_unverified', message: '终止后未获得 exit 证据（Bearer SECRET_CLOSE_999）。' }),
    }),
  });
  assert.equal(closeFailRes.ok, true);
  assert.match(closeFailRes.warning, /未获得 exit 证据/);
  assert.equal(closeFailRes.warning.includes('SECRET_CLOSE_999'), false);

  // close 挂死与 RPC+close 双挂死均受总预算封口
  const t1 = Date.now();
  const closeHangRes = await archiveCodexThread('th-arch-close-hang', {
    timeoutMs: 120,
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ initialize: {}, 'thread/archive': {} }, { useDefaults: false, close: () => new Promise(() => {}) }),
  });
  assert.equal(closeHangRes.ok, true);
  assert.match(closeHangRes.warning, /归档连接关闭超时/);
  assert.ok(Date.now() - t1 < 600);

  const t2 = Date.now();
  let seenArchiveTimeoutMs = null;
  const bothHangRes = await archiveCodexThread('th-arch-both-hang', {
    timeoutMs: 120,
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({ initialize: {}, 'thread/archive': () => new Promise(() => {}) }, {
      useDefaults: false,
      close: () => new Promise(() => {}),
      decorate: (c) => {
        const origReq = c.request.bind(c);
        c.request = (method, params, tMs) => {
          if (method === 'thread/archive') seenArchiveTimeoutMs = tMs;
          return origReq(method, params, tMs);
        };
      },
    }),
  });
  assert.equal(bothHangRes.ok, false);
  assert.match(bothHangRes.error, /超时/);
  assert.match(bothHangRes.warning, /归档连接关闭超时/);
  assert.ok(seenArchiveTimeoutMs !== null && seenArchiveTimeoutMs <= 90);
  assert.ok(Date.now() - t2 < 600);
});
