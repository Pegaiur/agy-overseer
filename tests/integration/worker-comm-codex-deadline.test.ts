// tests/integration/worker-comm-codex-deadline.test.ts — Wave 5 父/子 deadlineAt 单源对齐与 codex-gpt 发送前/分页/确权/终稿回读全窗口截断回归

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ContractError,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { STATIC_DRIVER_CAPABILITIES } from '@ovsr/drivers';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { PeerInlineHub } from '@ovsr/sidecar';
import { startCodexGptSession } from '../../packages/drivers/src/codex-gpt-session.ts';
import { buildLaunchRequestForStoredRun } from '../../packages/sidecar/src/case-engine-multi.ts';
import { buildDriverStartContext } from '../../packages/sidecar/src/driver-start-context.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string) {
  return {
    cwd: normalizeWinPath(dir),
    checkoutRoot: dir,
    checkoutKey: `git:${foldPathKey(dir)}`,
    repoKey: `git:${foldPathKey(dir)}/.git`,
    cwdRel: '.',
    gitState: 'git' as const,
  };
}

function makeStubDriver(id: 'agy-acp' | 'codex-gpt'): DriverPort {
  const staticCaps = STATIC_DRIVER_CAPABILITIES[id];
  return {
    id,
    capabilities: { stop: staticCaps.stop },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: false,
        async stop(): Promise<StopEvidence | null> {
          return null;
        },
        wait: async (): Promise<DriverRunOutcomePort> => ({ status: 'completed', reason: 'end_turn' }),
      };
    },
  };
}

function makeRegistry(drivers: readonly DriverPort[]): DriverRegistryPort {
  const map = new Map(drivers.map((d) => [d.id, d]));
  return {
    hasAdapter: (id) => map.has(id),
    getAdapter: (id) => map.get(id)!,
    resolveEffectiveCapabilities: (id) => {
      const d = map.get(id)!;
      const staticCaps =
        d.id === 'codex-gpt' ? STATIC_DRIVER_CAPABILITIES['codex-gpt'] : STATIC_DRIVER_CAPABILITIES['agy-acp'];
      return { ok: true, capabilities: staticCaps, unsatisfied: [], warnings: [] };
    },
    disposeAll: async () => {},
  };
}

interface FakeCodexBehavior {
  readonly hangInitialize?: boolean;
  readonly hangPreSendThreadRead?: boolean;
  readonly hangTurnStart?: boolean;
  readonly projectListPages?: number;
  readonly projectListDelayMs?: number;
  readonly emptyCompletedHangReadback?: boolean;
  readonly onMethod?: (method: string) => void;
}

function makeFakeCodexSpawn(behavior: FakeCodexBehavior) {
  return () => {
    const proc = new EventEmitter() as unknown as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      killed: boolean;
      kill: () => boolean;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.pid = 88881;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;
    const timers: NodeJS.Timeout[] = [];
    proc.kill = () => {
      proc.killed = true;
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
      if (proc.exitCode === null) {
        proc.exitCode = 0;
        setImmediate(() => {
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
      }
      return true;
    };
    let buf = '';
    let projectPageIdx = 0;
    let threadReadCount = 0;
    const send = (obj: Record<string, unknown>) => {
      if (!proc.killed) proc.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    proc.stdin.on('finish', () => proc.kill());
    proc.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method) behavior.onMethod?.(msg.method);
          if (msg.method === 'initialize') {
            if (!behavior.hangInitialize) send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'project/list') {
            const totalPages = behavior.projectListPages ?? 1;
            const delayMs = behavior.projectListDelayMs ?? 0;
            const page = projectPageIdx;
            projectPageIdx += 1;
            const reply = () =>
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  data: [],
                  nextCursor: page + 1 < totalPages ? `cursor-${page + 1}` : null,
                },
              });
            if (delayMs > 0) timers.push(setTimeout(reply, delayMs));
            else reply();
          } else if (msg.method === 'thread/start') {
            send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-dl-1' } } });
          } else if (msg.method === 'thread/read') {
            threadReadCount += 1;
            if (behavior.hangPreSendThreadRead && threadReadCount === 1) {
              // 挂起发前最终 thread/read
            } else if (behavior.emptyCompletedHangReadback && threadReadCount >= 2) {
              // 挂起完成后的空终稿回读 thread/read
            } else {
              send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-dl-1', turns: [] } } });
            }
          } else if (msg.method === 'turn/start') {
            if (!behavior.hangTurnStart) {
              send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
              if (behavior.emptyCompletedHangReadback) {
                timers.push(
                  setTimeout(() => {
                    send({
                      jsonrpc: '2.0',
                      method: 'turn/completed',
                      params: { threadId: 'th-dl-1', turn: { id: 'turn-1', status: 'completed' } },
                    });
                  }, 15),
                );
              }
            }
          } else if (msg.id !== undefined) {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        }
        idx = buf.indexOf('\n');
      }
    });
    return proc;
  };
}

test('Wave 5：父/子 deadlineAt 单源对齐、<50ms 不越界、driver-start-context 透传与 codex-gpt 全窗口截断', async () => {
  const dir = makeTempDir('ovsr-w5-deadline-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  let virtualNow = 1_000_000;
  const hub = new PeerInlineHub({
    instanceId: 'sc-w5',
    store,
    drivers: makeRegistry([makeStubDriver('agy-acp'), makeStubDriver('codex-gpt')]),
    launchChildRun: () => true,
    cancelChildRun: () => {},
    now: () => virtualNow,
  });
  hub.setEndpoint({ port: 12345, profile: 'next', mcpEntryPath: 'fake' });

  try {
    const started = store.startMultiMemberCase({
      requestId: 'req-w5-1',
      caseId: 'case-w5-1',
      instanceId: 'sc-w5',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      runIdsByMember: { m1: 'run-w5-parent' },
      planInput: {
        template: 'review_loop',
        title: 'w5-dl',
        brief: 'w5-dl',
        maxRuns: 8,
        peerMode: 'inline',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'agy-acp', adapter: 'agy-acp', canAsk: ['gpt', 'adv'] },
          { id: 'gpt', role: 'advisor', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const parentReq = buildLaunchRequestForStoredRun({
      store,
      runId: 'run-w5-parent',
      peerInline: hub,
      now: () => virtualNow,
      runDeadlineMs: 20_000,
    })!;
    assert.equal(parentReq.deadlineAt, 1_020_000);
    assert.equal(hub.getParentDeadlineAt('run-w5-parent'), 1_020_000);

    // 剩余 20ms 时 PeerInlineHub 等待不得按旧 50ms 下界越界
    virtualNow = 1_019_980;
    const token = hub.getParentTokenForTest('run-w5-parent')!;
    let timeoutMsg = '';
    const keepAlive = setTimeout(() => {}, 500);
    try {
      await hub.handlePeerAsk(
        { parentRunId: 'run-w5-parent', token, to: 'adv', question: 'tight deadline', timeoutMs: 5_000 },
        { isDraining: () => false },
      );
    } catch (err) {
      assert.ok(err instanceof ContractError && err.reason === 'PEER_TIMEOUT');
      timeoutMsg = err.message;
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(timeoutMsg.includes('20ms'), `剩余 20ms 绝不可向上钳制至 50ms，实际：${timeoutMsg}`);

    // 子 Run 为 codex-gpt（默认 7,200,000ms），必须受父 Run deadlineAt(1_020_000) 封顶并透传至 driver-start-context
    virtualNow = 1_015_000;
    const child = store.reserveInlinePeerAsk({
      childRunId: 'run-w5-child-gpt',
      caseId: started.caseId,
      segment: 1,
      parentRunId: 'run-w5-parent',
      parentMemberId: 'm1',
      instanceId: 'sc-w5',
      toMemberId: 'gpt',
      toAdapter: 'codex-gpt',
      workspaceId: null,
      question: 'quick check',
      inlineSeq: 2,
      parentStage: 'implement',
    });
    const childReq = buildLaunchRequestForStoredRun({
      store,
      runId: child.childRunId,
      peerInline: hub,
      now: () => virtualNow,
    })!;
    assert.equal(childReq.deadlineAt, 1_020_000);
    const startCtx = buildDriverStartContext({
      req: childReq,
      instanceId: 'sc-w5',
      store,
      enqueueRunOp: async (_id, op) => op(),
      assertEligible: () => {},
    });
    assert.equal(startCtx.deadlineAt, 1_020_000);

    // 1) 已过外部 deadlineAt：发前直接 blocked/deadline_exceeded + preStartBlocked=true
    let turnStartCalled = false;
    const expiredOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() - 10 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: true,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      spawnFn: makeFakeCodexSpawn({
        onMethod: (m) => {
          if (m === 'turn/start') turnStartCalled = true;
        },
      }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(expiredOut.status, 'blocked');
    assert.equal(expiredOut.reason, 'deadline_exceeded');
    assert.equal(expiredOut.preStartBlocked, true);
    assert.equal(turnStartCalled, false);

    // 2) P1-1a：挂起 initialize 撞外部 deadlineAt -> 必须归一为 blocked/deadline_exceeded + preStartBlocked=true
    const tInit = Date.now();
    const initOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 90 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: true,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn({ hangInitialize: true }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(initOut.status, 'blocked');
    assert.equal(initOut.reason, 'deadline_exceeded');
    assert.equal(initOut.preStartBlocked, true);
    assert.ok(Date.now() - tInit < 1_500);

    // 3) P1-1b：发前最终 thread/read 挂起撞外部 deadlineAt -> 必须归一为 blocked/deadline_exceeded（非 unknown/pre_send_check_failed）
    const tPreRead = Date.now();
    const preReadOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 100 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: false,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn({ hangPreSendThreadRead: true }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(preReadOut.status, 'blocked');
    assert.equal(preReadOut.reason, 'deadline_exceeded');
    assert.equal(preReadOut.preStartBlocked, true);
    assert.ok(Date.now() - tPreRead < 1_500);

    // 4) P1-2：4 页慢 project/list（每页 60ms）受 100ms 外部期限逐页重算提前止步，不跑完 4 页且落 blocked/deadline_exceeded
    let projectListCalls = 0;
    let projTurnCalled = false;
    const tProj = Date.now();
    const projOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 100 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: false,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn({
        projectListPages: 4,
        projectListDelayMs: 60,
        onMethod: (m) => {
          if (m === 'project/list') projectListCalls += 1;
          if (m === 'turn/start') projTurnCalled = true;
        },
      }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(projOut.status, 'blocked');
    assert.equal(projOut.reason, 'deadline_exceeded');
    assert.equal(projOut.preStartBlocked, true);
    assert.equal(projTurnCalled, false);
    assert.ok(projectListCalls > 0 && projectListCalls < 4, `project/list 须在外部期限到期前止步，实测调用 ${projectListCalls} 页`);
    assert.ok(Date.now() - tProj < 1_500);

    // 5) turn/start 确权等待受 context.deadlineAt 裁剪（已发后未知态保留 unknown/turn_start_failed）
    const tStart = Date.now();
    const hangOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 120 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: true,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn({
        hangTurnStart: true,
        onMethod: (m) => {
          if (m === 'turn/start') turnStartCalled = true;
        },
      }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(turnStartCalled, true);
    assert.equal(hangOut.status, 'unknown');
    assert.equal(hangOut.reason, 'turn_start_failed');
    assert.ok(Date.now() - tStart < 1_500);

    // 6) P2-5：持久线程完成但空终稿时，最后一次 thread/read 回读同样受 hardDeadlineAt 裁剪而非死等 30s rpcTimeoutMs
    const tReadback = Date.now();
    const rbOut = await startCodexGptSession({
      context: { ...startCtx, runsDir: dir, deadlineAt: Date.now() + 140 },
      cwd: dir,
      promptText: 'hi',
      ephemeral: false,
      pendingDeliveryMeta: {},
      executable: 'codex',
      baseEnv: {},
      platform: process.platform,
      rpcTimeoutMs: 30_000,
      spawnFn: makeFakeCodexSpawn({ emptyCompletedHangReadback: true }) as unknown as Parameters<typeof startCodexGptSession>[0]['spawnFn'],
    }).wait();
    assert.equal(rbOut.status, 'unknown');
    assert.equal(rbOut.reason, 'empty_output');
    assert.ok(Date.now() - tReadback < 1_500, `空终稿最后一次 thread/read 回读须受 hardDeadlineAt 裁剪`);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
