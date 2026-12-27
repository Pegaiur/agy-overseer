// tests/unit/drivers/codex-gpt-outcome.test.ts — K-02 缺失远端状态不得凭正文推断 completed 专项回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { DriverStartContextPort } from '@ovsr/protocol';
import { createCodexGptDriver } from '../../../packages/drivers/src/codex-gpt.ts';
import {
  extractMatchedCodexTurnReadback,
  finalizeCodexSessionOutcome,
  parseCodexTurnCompletedNotification,
} from '../../../packages/drivers/src/codex-gpt-connection.ts';
import { arbitrateAcpOutcome } from '../../../packages/drivers/src/acp-lifecycle-helpers.ts';

function makeMockCodexSpawn(
  onMsg: (
    msg: Record<string, unknown>,
    ctx: { idx: number; push: (obj: Record<string, unknown>) => void; stopNow: () => void },
  ) => void,
) {
  let idx = 0;
  return (() => {
    idx += 1;
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.pid = 77000 + idx;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.signalCode = null;
    const stopNow = () => {
      if (child.exitCode !== null) return;
      child.killed = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      queueMicrotask(() => {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
    };
    child.kill = () => {
      stopNow();
      return true;
    };
    const push = (obj: Record<string, unknown>) => child.stdout.write(`${JSON.stringify(obj)}\n`);
    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg['method'] === 'initialize' && msg['id'] !== undefined) {
          push({ jsonrpc: '2.0', id: msg['id'], result: {} });
        } else if (msg['method'] === 'project/list' && msg['id'] !== undefined) {
          push({ jsonrpc: '2.0', id: msg['id'], result: { projects: [] } });
        } else if (msg['method'] === 'thread/name/set' && msg['id'] !== undefined) {
          push({ jsonrpc: '2.0', id: msg['id'], result: { ok: true } });
        } else {
          onMsg(msg, { idx, push, stopNow });
        }
      }
    });
    child.stdin.on('end', () => child.kill());
    return child;
  }) as never;
}

test('K-02 盲审补测：缺失远端 status 但有正文时，断线补读与 turn/completed 通知均保持 unknown 且不写 report.md', async () => {
  // 1. 纯函数断言：断线补读缺 status 且有正文 -> unknown / isTerminal=false
  const readbackMissingStatus = extractMatchedCodexTurnReadback({
    rawRead: {
      thread: {
        id: 't-miss',
        turns: [{ id: 'turn-1', outputText: '有正文但缺远端 status 绝不可推断 completed' }],
      },
    },
    expectedThreadId: 't-miss',
    targetTurnId: 'turn-1',
  });
  assert.ok(readbackMissingStatus);
  assert.equal(readbackMissingStatus.status, 'unknown');
  assert.equal(readbackMissingStatus.isTerminal, false);

  // 2. 纯函数断言：turn/completed 通知缺 status 或空白 status -> unknown
  const parsedMissing = parseCodexTurnCompletedNotification({
    threadId: 't-miss',
    turn: { id: 'turn-1', outputText: '缺失状态的正文' },
  });
  assert.equal(parsedMissing.status, 'unknown');

  const parsedBlank = parseCodexTurnCompletedNotification({
    threadId: 't-miss',
    turn: { id: 'turn-1', status: '   ', outputText: '空白状态的正文' },
  });
  assert.equal(parsedBlank.status, 'unknown');

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-k02-missing-status-'));
  const baseRunCtx = (runId: string): DriverStartContextPort => ({
    runId,
    instanceId: 'inst-k02',
    caseId: 'case-k02-miss',
    segment: 1,
    memberId: 'm1',
    role: 'gpt',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    cwd: process.cwd(),
    runsDir,
    brief: 'k02 missing status check',
    ephemeralTriState: 'persistent',
  });

  try {
    // 3. 端到端：断线补读缺 status 但返回非空正文 -> 保持 unknown，不产成功报告、不写盘
    {
      const driver = createCodexGptDriver({
        resolveExe: () => '/fake/codex',
        spawnFn: makeMockCodexSpawn((msg, { idx, push, stopNow }) => {
          if (msg['method'] === 'thread/start' && msg['id'] !== undefined) {
            push({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr-rb-miss', ephemeral: false } } });
          } else if (msg['method'] === 'thread/read' && msg['id'] !== undefined) {
            push({
              jsonrpc: '2.0',
              id: msg['id'],
              result: {
                thread: {
                  id: 'thr-rb-miss',
                  turns:
                    idx === 1
                      ? []
                      : [{ id: 'turn-rb-miss', outputText: '补读带正文但无 status 不可释放占位' }],
                },
              },
            });
          } else if (msg['method'] === 'turn/start' && msg['id'] !== undefined) {
            push({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-rb-miss' } } });
            stopNow();
          }
        }),
      });
      const out = await (await driver.start(baseRunCtx('run-rb-miss-status'))).wait();
      assert.equal(out.status, 'unknown');
      assert.equal(out.reason, 'connection_lost');
      assert.equal(out.reportText, undefined);
      assert.equal(fs.existsSync(path.join(runsDir, 'run-rb-miss-status', 'report.md')), false);
    }

    // 4. 端到端：已有流式正文，turn/completed 通知缺 status -> 保持 unknown/turn_status_unknown，不产成功报告、不写盘
    {
      const driver = createCodexGptDriver({
        resolveExe: () => '/fake/codex',
        spawnFn: makeMockCodexSpawn((msg, { push }) => {
          if (msg['method'] === 'thread/start' && msg['id'] !== undefined) {
            push({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr-tc-miss', ephemeral: false } } });
          } else if (msg['method'] === 'thread/read' && msg['id'] !== undefined) {
            push({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr-tc-miss', turns: [] } } });
          } else if (msg['method'] === 'turn/start' && msg['id'] !== undefined) {
            push({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-tc-miss' } } });
            push({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: 'thr-tc-miss',
                turnId: 'turn-tc-miss',
                item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '流式正文' },
              },
            });
            push({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: {
                threadId: 'thr-tc-miss',
                turnId: 'turn-tc-miss',
                turn: { id: 'turn-tc-miss', outputText: '缺失状态的完成通知' },
              },
            });
          }
        }),
      });
      const out = await (await driver.start(baseRunCtx('run-tc-miss-status'))).wait();
      assert.equal(out.status, 'unknown');
      assert.equal(out.reason, 'turn_status_unknown');
      assert.equal(out.reportText, undefined);
      assert.equal(fs.existsSync(path.join(runsDir, 'run-tc-miss-status', 'report.md')), false);
    }
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test('Wave 1：Codex 与 ACP 停稳降级统一使用 resolveUnsettledStopReason（停写 process_exit_unverified，ACP 取消尊重 residualRisk）', () => {
  const settledEv = {
    protocolStop: true,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  } as const;
  const unsettledNoRisk = {
    protocolStop: false,
    forced: false,
    killExit: null,
    exitSeen: false,
    closeSeen: false,
    residualRisk: null,
  } as const;
  const unsettledForcedWithRisk = {
    protocolStop: false,
    forced: true,
    killExit: 0,
    exitSeen: true,
    closeSeen: true,
    residualRisk: 'descendants_unverified' as const,
  };

  // 1. Codex：主进程/回读进程未停稳且无 residualRisk 落 stop_proof_incomplete（停写 process_exit_unverified）
  const codexMainUnsettled = finalizeCodexSessionOutcome({
    baseOutcome: { status: 'completed', reason: 'completed', bindingPatch: {} },
    mainEvidence: unsettledNoRisk,
    readbackStopEvidence: settledEv,
    warnings: [],
  });
  assert.equal(codexMainUnsettled.status, 'unknown');
  assert.equal(codexMainUnsettled.reason, 'stop_proof_incomplete');
  assert.equal(codexMainUnsettled.result?.['originalStatus'], 'completed');
  assert.equal(codexMainUnsettled.result?.['originalReason'], 'completed');

  const codexReadbackRisk = finalizeCodexSessionOutcome({
    baseOutcome: { status: 'failed', reason: 'turn_failed', bindingPatch: {} },
    mainEvidence: settledEv,
    readbackStopEvidence: unsettledForcedWithRisk,
    warnings: [],
  });
  assert.equal(codexReadbackRisk.status, 'unknown');
  assert.equal(codexReadbackRisk.reason, 'descendants_unverified');
  assert.equal(codexReadbackRisk.result?.['originalStatus'], 'failed');
  assert.equal(codexReadbackRisk.result?.['originalReason'], 'turn_failed');

  // 2. ACP 取消分支遇未停稳且存在具体 residualRisk 时须尊重 residualRisk 不得绕过为 forced_stop，并保留业务原始诊断
  const acpCancelWithRisk = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'user_stop',
    endTurnReceived: false,
    promptStopReason: 'cancelled',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: unsettledForcedWithRisk,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(acpCancelWithRisk.status, 'unknown');
  assert.equal(acpCancelWithRisk.reason, 'descendants_unverified');
  assert.equal(acpCancelWithRisk.result?.['originalStatus'], 'cancelled');
  assert.equal(acpCancelWithRisk.result?.['originalReason'], 'cancelled');

  // 3. ACP 非取消未停稳无 residualRisk 落 stop_proof_incomplete，且强杀有具体 residualRisk 优先返回 residualRisk
  const acpUnsettledNoRisk = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: unsettledNoRisk,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(acpUnsettledNoRisk.status, 'unknown');
  assert.equal(acpUnsettledNoRisk.reason, 'stop_proof_incomplete');

  const acpForcedWithRisk = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: new Error('prompt boom'),
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: unsettledForcedWithRisk,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(acpForcedWithRisk.status, 'unknown');
  assert.equal(acpForcedWithRisk.reason, 'descendants_unverified');
  assert.equal(acpForcedWithRisk.result?.['originalStatus'], 'failed');
  assert.equal(acpForcedWithRisk.result?.['originalReason'], 'prompt_failed');
});
