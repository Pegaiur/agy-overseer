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
  buildCodexCompletedOutcome,
  extractMatchedCodexTurnReadback,
  finalizeCodexSessionOutcome,
  parseCodexTurnCompletedNotification,
  settleCodexTurnAfterLoop,
} from '../../../packages/drivers/src/codex-gpt-connection.ts';
import {
  CODEX_PREVIEW_MAX_CHARS,
  CODEX_RECONCILE_EXCERPT_MAX_BYTES,
  clipReconcileExcerptUtf8,
  collectCodexFinalReport,
  extractTurnOutcomeFromThread,
  matchDesktopProject,
  trimCodexReportEdges,
} from '../../../packages/drivers/src/codex-gpt-protocol.ts';
import { resolveSettlementPreviews } from '../../../packages/sidecar/src/settlement-diagnostics.ts';
import { parseOvsrAction } from '@ovsr/protocol';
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

test('Codex 终态摘要与预览剥离顶层 ovsr-action 围栏：短报告/嵌套示例/纯围栏/空回/180-400 与 reconcile 契约', async () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-codex-fence-'));
  try {
    // 1. 短报告含尾部顶层围栏：summary / preview / result.preview 剥离围栏，reportText / report.md / bytes 无损保留
    const shortBody = '结论：检查通过，无阻塞问题。';
    const trailingFence = '```ovsr-action\n{"action":"complete"}\n```';
    const shortReport = `${shortBody}\n\n${trailingFence}`;
    const shortOut = buildCodexCompletedOutcome({
      runId: 'run-short-fence',
      runsDir,
      reportText: shortReport,
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(shortOut.status, 'completed');
    assert.equal(shortOut.summary, shortBody);
    assert.equal(shortOut.preview, shortBody);
    assert.equal(shortOut.result?.['preview'], shortBody);
    assert.equal(shortOut.reportText, shortReport);
    assert.equal(shortOut.result?.['bytes'], Buffer.byteLength(shortReport, 'utf8'));
    assert.equal(fs.readFileSync(path.join(runsDir, 'run-short-fence', 'report.md'), 'utf8'), shortReport);
    const parsedShort = parseOvsrAction(shortOut.reportText, { completeConfirmed: true });
    assert.equal(parsedShort.ok, true);
    assert.equal(parsedShort.action?.action, 'complete');

    // 2. 长度契约：260 字正文 + 尾部围栏 -> summary/result.preview 限 180 字，顶层 preview 保持完整 260 字（供 Sidecar 400 字预览）
    const body260 = '甲'.repeat(260);
    const out260 = buildCodexCompletedOutcome({
      runId: 'run-260-fence',
      runsDir,
      reportText: `${body260}\n\n${trailingFence}`,
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(out260.summary, body260.slice(0, CODEX_PREVIEW_MAX_CHARS));
    assert.equal(out260.result?.['preview'], body260.slice(0, CODEX_PREVIEW_MAX_CHARS));
    assert.equal(out260.preview, body260);
    assert.equal(String(out260.preview).includes('ovsr-action'), false);

    // 3. 460 字正文 + 尾部围栏 -> 顶层 preview 保持完整 460 字（不提前截成 180 或 400）
    const body460 = '乙'.repeat(460);
    const out460 = buildCodexCompletedOutcome({
      runId: 'run-460-fence',
      runsDir,
      reportText: `${body460}\n\n${trailingFence}`,
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(out460.summary?.length, CODEX_PREVIEW_MAX_CHARS);
    assert.equal(String(out460.result?.['preview']).length, CODEX_PREVIEW_MAX_CHARS);
    assert.equal(out460.preview, body460);

    // 4. artifact_write_failed 分支：result.preview 与顶层 preview 同样剥离顶层围栏且不泄露原始围栏
    const failRunDir = path.join(runsDir, 'run-fail-fence');
    fs.mkdirSync(path.join(failRunDir, 'report.md'), { recursive: true });
    const failOut = buildCodexCompletedOutcome({
      runId: 'run-fail-fence',
      runsDir,
      reportText: `${body260}\n\n${trailingFence}`,
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(failOut.status, 'failed');
    assert.equal(failOut.reason, 'artifact_write_failed');
    assert.equal(failOut.preview, body260);
    assert.equal(failOut.result?.['preview'], body260.slice(0, CODEX_PREVIEW_MAX_CHARS));
    assert.equal(failOut.result?.['bytes'], Buffer.byteLength(`${body260}\n\n${trailingFence}`, 'utf8'));

    // 5. 普通代码块与 4 种嵌套示例（四反引号、列表项缩进、4 空格缩进、引用块）完整保留，仅剥离尾部顶层动作围栏
    const nestedBody = [
      '说明：保留普通代码块与嵌套示例。',
      '```ts\nconst ok = true;\n```',
      '```json\n{"example":1}\n```',
      '````markdown\n```ovsr-action\n{"action":"complete"}\n```\n````',
      '- 列表示例：\n  ```ovsr-action\n  {"action":"complete"}\n  ```',
      '    ```ovsr-action\n    {"action":"complete"}\n    ```',
      '> ```ovsr-action\n> {"action":"complete"}\n> ```',
    ].join('\n\n');
    const nestedReport = `${nestedBody}\n\n${trailingFence}`;
    const nestedOut = buildCodexCompletedOutcome({
      runId: 'run-nested-fence',
      runsDir,
      reportText: nestedReport,
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(nestedOut.preview, nestedBody);
    assert.equal(nestedOut.reportText, nestedReport);
    assert.ok(String(nestedOut.preview).includes('const ok = true;'));
    assert.ok(String(nestedOut.preview).includes('````markdown'));
    assert.ok(String(nestedOut.preview).includes('- 列表示例：'));
    assert.ok(String(nestedOut.preview).includes('    ```ovsr-action'));
    assert.ok(String(nestedOut.preview).includes('> ```ovsr-action'));

    // 5b. 首行即为 4 空格缩进 ~~~ovsr-action 示例 + 正文 + 真实尾部反引号动作围栏：
    //     必须真实经过生产入口（collectCodexFinalReport / parseCodexTurnCompletedNotification /
    //     extractTurnOutcomeFromThread / settleCodexTurnAfterLoop），断言全部摘要/预览/结算预览/reconcile 预览
    //     均保留缩进示例与正文且剥离真实尾部围栏，reportText/report.md 保持首行缩进与动作可解析；
    //     相邻 0 缩进纯动作围栏仍保持 completed 且预览为空
    const firstLineIndentedReport = [
      '    ~~~ovsr-action',
      '    {"action":"ask_human","question":"示例"}',
      '    ~~~',
      '',
      '正文结论：已完成修复。',
      '',
      trailingFence,
    ].join('\n');
    const withLeadingBlankLines = `\n  \r\n${firstLineIndentedReport}\n  `;

    // trimCodexReportEdges 仅裁去首部纯空行与尾部空白，保留首行水平缩进，纯空白归 ''
    assert.equal(trimCodexReportEdges(''), '');
    assert.equal(trimCodexReportEdges('   \n\t\r\n  '), '');
    assert.equal(trimCodexReportEdges(withLeadingBlankLines), firstLineIndentedReport);

    // 生产入口 1：collectCodexFinalReport（带 phase / 无 phase / fallbackOutputText）
    assert.equal(
      collectCodexFinalReport([{ id: 'm-ind-1', phase: 'final_answer', text: withLeadingBlankLines }]),
      firstLineIndentedReport,
    );
    assert.equal(
      collectCodexFinalReport([{ id: 'm-ind-2', phase: null, text: firstLineIndentedReport }]),
      firstLineIndentedReport,
    );
    assert.equal(collectCodexFinalReport([], withLeadingBlankLines), firstLineIndentedReport);

    // 生产入口 2：parseCodexTurnCompletedNotification（outputText 回退保留首行缩进）
    const parsedNotif = parseCodexTurnCompletedNotification({
      threadId: 't-ind',
      turn: { id: 'turn-ind', status: 'completed', outputText: withLeadingBlankLines },
    });
    assert.equal(parsedNotif.outputText, firstLineIndentedReport);

    // 生产入口 3：extractTurnOutcomeFromThread（items 与 outputText/finalText 回退保留首行缩进）
    const extractedFromItems = extractTurnOutcomeFromThread(
      {
        thread: {
          id: 't-ind',
          turns: [
            {
              id: 'turn-ind-items',
              status: 'completed',
              items: [{ id: 'i1', type: 'agentMessage', phase: 'final_answer', text: withLeadingBlankLines }],
            },
          ],
        },
      },
      'turn-ind-items',
    );
    assert.equal(extractedFromItems.finalText, firstLineIndentedReport);
    const extractedFromOutputText = extractTurnOutcomeFromThread(
      {
        thread: {
          id: 't-ind',
          turns: [{ id: 'turn-ind-fb', status: 'completed', outputText: firstLineIndentedReport }],
        },
      },
      'turn-ind-fb',
    );
    assert.equal(extractedFromOutputText.finalText, firstLineIndentedReport);

    // 生产入口 4：settleCodexTurnAfterLoop 端到端产出 summary / preview / result.preview / report.md / Settlement 预览
    const settledIndented = await settleCodexTurnAfterLoop({
      runId: 'run-first-line-indented',
      runsDir,
      effectiveEphemeral: false,
      threadId: null,
      turnTerminalStatus: 'completed',
      turnTerminalError: null,
      interactionLoopBroken: false,
      agentItems: [{ id: 'a-ind', phase: 'final_answer', text: withLeadingBlankLines }],
      turnFallbackOutputText: parsedNotif.outputText,
      bindingPatch: {},
    });
    assert.equal(settledIndented.outcome.status, 'completed');
    assert.ok(String(settledIndented.outcome.summary).includes('~~~ovsr-action'));
    assert.ok(String(settledIndented.outcome.summary).includes('正文结论：已完成修复。'));
    assert.equal(String(settledIndented.outcome.summary).includes('```ovsr-action'), false);
    assert.ok(String(settledIndented.outcome.preview).includes('~~~ovsr-action'));
    assert.ok(String(settledIndented.outcome.preview).includes('正文结论：已完成修复。'));
    assert.equal(String(settledIndented.outcome.preview).includes('```ovsr-action'), false);
    assert.equal(String(settledIndented.outcome.result?.['preview']).includes('```ovsr-action'), false);
    assert.equal(settledIndented.outcome.reportText, firstLineIndentedReport);
    assert.equal(
      fs.readFileSync(path.join(runsDir, 'run-first-line-indented', 'report.md'), 'utf8'),
      firstLineIndentedReport,
    );
    const parsedIndentedAction = parseOvsrAction(settledIndented.outcome.reportText, {
      completeConfirmed: true,
    });
    assert.equal(parsedIndentedAction.ok, true);
    assert.equal(parsedIndentedAction.action?.action, 'complete');

    const settlementIndented = resolveSettlementPreviews({
      summary: settledIndented.outcome.summary,
      preview: settledIndented.outcome.preview,
      rawReport: settledIndented.outcome.reportText,
    });
    assert.ok(String(settlementIndented.summary).includes('~~~ovsr-action'));
    assert.equal(String(settlementIndented.summary).includes('```ovsr-action'), false);
    assert.ok(String(settlementIndented.preview).includes('~~~ovsr-action'));
    assert.equal(String(settlementIndented.preview).includes('```ovsr-action'), false);

    // reconcile 路径：使用 extractTurnOutcomeFromThread 真实产出的 finalText
    const recFirstLine = clipReconcileExcerptUtf8(
      extractedFromItems.finalText,
      CODEX_RECONCILE_EXCERPT_MAX_BYTES,
    );
    assert.ok(recFirstLine.preview.includes('~~~ovsr-action'));
    assert.ok(recFirstLine.preview.includes('正文结论：已完成修复。'));
    assert.equal(recFirstLine.preview.includes('```ovsr-action'), false);
    assert.equal(recFirstLine.excerpt, firstLineIndentedReport.trim());
    assert.equal(recFirstLine.truncated, false);

    // 相邻场景：0 缩进纯波浪号/反引号动作围栏仍剥离为空
    for (const pure of [trailingFence, '~~~ovsr-action\n{"action":"complete"}\n~~~']) {
      assert.equal(clipReconcileExcerptUtf8(pure, CODEX_RECONCILE_EXCERPT_MAX_BYTES).preview, '');
    }

    // 6. 纯顶层动作围栏报告：经 settleCodexTurnAfterLoop 保持 completed 与完整 report.md，但不透出围栏
    for (const [idx, fence] of [
      trailingFence,
      '~~~ovsr-action\n{"action":"complete"}\n~~~',
      '  ````OVSR-ACTION\n{"action":"complete"}\n````',
    ].entries()) {
      const runId = `run-pure-fence-${idx}`;
      const settled = await settleCodexTurnAfterLoop({
        runId,
        runsDir,
        effectiveEphemeral: false,
        threadId: null,
        turnTerminalStatus: 'completed',
        turnTerminalError: null,
        interactionLoopBroken: false,
        agentItems: [{ id: 'a1', phase: 'final_answer', text: fence }],
        turnFallbackOutputText: null,
        bindingPatch: {},
      });
      assert.equal(settled.outcome.status, 'completed');
      assert.equal(settled.outcome.reason, 'completed');
      assert.equal(settled.stopCause, 'completed');
      assert.equal(settled.outcome.summary, undefined);
      assert.equal(settled.outcome.preview, undefined);
      assert.equal(settled.outcome.result?.['preview'], '');
      assert.equal(settled.outcome.reportText, fence.trim());
      assert.equal(settled.outcome.result?.['bytes'], Buffer.byteLength(fence.trim(), 'utf8'));
      assert.equal(fs.readFileSync(path.join(runsDir, runId, 'report.md'), 'utf8'), fence.trim());
      assert.equal(parseOvsrAction(settled.outcome.reportText, { completeConfirmed: true }).ok, true);
    }

    // 6b. 前导 BOM 的纯 ask_human 围栏：须剥离 BOM、不透出围栏且保留显式 ask_human 裁决；
    //     相邻带 BOM 的四空格缩进示例仍须保留示例并剥离真实尾部围栏
    const bomAskFence = '\uFEFF```ovsr-action\n{"action":"ask_human","question":"请确认方案？"}\n```';
    const bomNotified = parseCodexTurnCompletedNotification({
      turn: { id: 't-bom', status: 'completed', outputText: bomAskFence },
    });
    const bomSettled = await settleCodexTurnAfterLoop({
      runId: 'run-bom-ask',
      runsDir,
      effectiveEphemeral: false,
      threadId: null,
      turnTerminalStatus: 'completed',
      turnTerminalError: null,
      interactionLoopBroken: false,
      agentItems: bomNotified.items,
      turnFallbackOutputText: bomNotified.outputText,
      bindingPatch: {},
    });
    assert.equal(bomSettled.outcome.status, 'completed');
    assert.equal(bomSettled.outcome.summary, undefined);
    assert.equal(bomSettled.outcome.preview, undefined);
    assert.equal(bomSettled.outcome.result?.['preview'], '');
    const parsedBomAction = parseOvsrAction(bomSettled.outcome.reportText, { completeConfirmed: true });
    assert.equal(parsedBomAction.ok, true);
    assert.equal(parsedBomAction.implicit, false);
    assert.equal(parsedBomAction.action?.action, 'ask_human');

    const bomIndentedExtracted = extractTurnOutcomeFromThread(
      {
        thread: {
          id: 't-bom-ind',
          turns: [{ id: 'turn-1', status: 'completed', outputText: `\uFEFF${firstLineIndentedReport}` }],
        },
      },
      'turn-1',
    );
    const bomIndentedRec = clipReconcileExcerptUtf8(
      bomIndentedExtracted.finalText,
      CODEX_RECONCILE_EXCERPT_MAX_BYTES,
    );
    assert.ok(bomIndentedRec.preview.includes('~~~ovsr-action'));
    assert.equal(bomIndentedRec.preview.includes('```ovsr-action'), false);

    // 6c. 多 Tab 缩进（\t\t~~~ovsr-action）示例 + 正文 + 真实尾部 ask_human 围栏：须保留示例、剥离真实动作且正常解析 ask_human
    const multiTabAskFence = '```ovsr-action\n{"action":"ask_human","question":"多 Tab 后请确认？"}\n```';
    const multiTabReport = [
      '\t\t~~~ovsr-action',
      '\t\t{"action":"complete","outcome":"approve"}',
      '\t\t~~~',
      '',
      '正文结论：多 Tab 示例应保留。',
      '',
      multiTabAskFence,
    ].join('\n');
    const multiTabExtracted = extractTurnOutcomeFromThread(
      {
        thread: {
          id: 't-multitab',
          turns: [
            {
              id: 'turn-1',
              status: 'completed',
              items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: multiTabReport }],
            },
          ],
        },
      },
      'turn-1',
    );
    const multiTabSettled = await settleCodexTurnAfterLoop({
      runId: 'run-multitab-indented',
      runsDir,
      effectiveEphemeral: false,
      threadId: null,
      turnTerminalStatus: 'completed',
      turnTerminalError: null,
      interactionLoopBroken: false,
      agentItems: [{ id: 'm1', phase: 'final_answer', text: multiTabReport }],
      turnFallbackOutputText: null,
      bindingPatch: {},
    });
    assert.ok(String(multiTabSettled.outcome.preview).includes('~~~ovsr-action'));
    assert.ok(String(multiTabSettled.outcome.preview).includes('正文结论：多 Tab 示例应保留。'));
    assert.equal(String(multiTabSettled.outcome.preview).includes('```ovsr-action'), false);
    const parsedMultiTab = parseOvsrAction(multiTabSettled.outcome.reportText, { completeConfirmed: true });
    assert.equal(parsedMultiTab.ok, true);
    assert.equal(parsedMultiTab.action?.action, 'ask_human');
    const multiTabRec = clipReconcileExcerptUtf8(
      multiTabExtracted.finalText,
      CODEX_RECONCILE_EXCERPT_MAX_BYTES,
    );
    assert.ok(multiTabRec.preview.includes('~~~ovsr-action'));
    assert.equal(multiTabRec.preview.includes('```ovsr-action'), false);

    // 7. 真正无输出保持 unknown/empty_output
    const emptySettled = await settleCodexTurnAfterLoop({
      runId: 'run-true-empty',
      runsDir,
      effectiveEphemeral: false,
      threadId: null,
      turnTerminalStatus: 'completed',
      turnTerminalError: null,
      interactionLoopBroken: false,
      agentItems: [],
      turnFallbackOutputText: '   \n',
      bindingPatch: {},
    });
    assert.equal(emptySettled.outcome.status, 'unknown');
    assert.equal(emptySettled.outcome.reason, 'empty_output');
    assert.equal(emptySettled.stopCause, 'empty_output');

    // 8. clipReconcileExcerptUtf8：preview 剥离顶层围栏（纯围栏为空、嵌套保留），replyExcerpt/replyTruncated 保持对原始文本 UTF-8 4096B 安全截断
    const recShort = clipReconcileExcerptUtf8(shortReport, CODEX_RECONCILE_EXCERPT_MAX_BYTES);
    assert.equal(recShort.preview, shortBody);
    assert.equal(recShort.excerpt, shortReport);
    assert.equal(recShort.truncated, false);

    const recPure = clipReconcileExcerptUtf8(trailingFence, CODEX_RECONCILE_EXCERPT_MAX_BYTES);
    assert.equal(recPure.preview, '');
    assert.equal(recPure.excerpt, trailingFence);
    assert.equal(recPure.truncated, false);

    const recNested = clipReconcileExcerptUtf8(nestedReport, CODEX_RECONCILE_EXCERPT_MAX_BYTES);
    assert.equal(recNested.preview, nestedBody.slice(0, CODEX_PREVIEW_MAX_CHARS));
    assert.equal(recNested.truncated, false);

    const longUtf8 = `${'中'.repeat(1600)}\n\n${trailingFence}`;
    const recLong = clipReconcileExcerptUtf8(longUtf8, CODEX_RECONCILE_EXCERPT_MAX_BYTES);
    assert.equal(recLong.truncated, true);
    assert.ok(Buffer.byteLength(recLong.excerpt, 'utf8') <= CODEX_RECONCILE_EXCERPT_MAX_BYTES);
    assert.equal(recLong.preview, '中'.repeat(CODEX_PREVIEW_MAX_CHARS));
    assert.equal(recLong.excerpt, Buffer.from(longUtf8, 'utf8').subarray(0, Math.floor(CODEX_RECONCILE_EXCERPT_MAX_BYTES / 3) * 3).toString('utf8'));

    // 8b. 多段终稿 reconcile 原始摘录与截断标志边界：首段 4093B + 次段 " B" 与 "B" 均保持原 .trim() 4096B 未截断契约
    for (const secondText of [' B', 'B']) {
      const multiExtracted = extractTurnOutcomeFromThread(
        {
          thread: {
            id: 't-multi-4096',
            turns: [
              {
                id: 'turn-1',
                status: 'completed',
                items: [
                  { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'A'.repeat(4093) },
                  { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: secondText },
                ],
              },
            ],
          },
        },
        'turn-1',
      );
      const multiRec = clipReconcileExcerptUtf8(
        multiExtracted.finalText,
        CODEX_RECONCILE_EXCERPT_MAX_BYTES,
      );
      assert.equal(Buffer.byteLength(multiExtracted.finalText, 'utf8'), 4096);
      assert.equal(multiRec.truncated, false);
      assert.ok(multiRec.excerpt.endsWith('\n\nB'));
    }
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test('matchDesktopProject 与异盘根证据：兼容 8.3/Junction/\\\\?\\、盘根 / 与 C:/ 边界及跨平台合成路径零 realpath', () => {
  const isWin = process.platform === 'win32';
  const aliasMap = new Map<string, string>(
    isWin
      ? [
          ['C:\\SHORTN~1\\repo', 'C:\\ShortNameLong\\repo'],
          ['C:\\SHORTN~1\\repo\\sub', 'C:\\ShortNameLong\\repo\\sub'],
          ['D:\\junc-to-c', 'C:\\ShortNameLong\\repo'],
          ['\\\\?\\C:\\ShortNameLong\\repo', 'C:\\ShortNameLong\\repo'],
          ['C:\\ShortNameLong\\repo', 'C:\\ShortNameLong\\repo'],
          ['C:\\ShortNameLong\\repo\\sub', 'C:\\ShortNameLong\\repo\\sub'],
          ['C:\\ShortNameLong\\repo2', 'C:\\ShortNameLong\\repo2'],
        ]
      : [
          ['/short-alias/repo', '/real/long/repo'],
          ['/short-alias/repo/sub', '/real/long/repo/sub'],
          ['/junc-to-repo', '/real/long/repo'],
          ['/real/long/repo', '/real/long/repo'],
          ['/real/long/repo/sub', '/real/long/repo/sub'],
          ['/real/long/repo2', '/real/long/repo2'],
        ],
  );
  const fakeRealpath = (p: string): string => {
    for (const [k, v] of aliasMap.entries()) {
      const match = isWin ? p.toLowerCase() === k.toLowerCase() : p === k;
      if (match) return v;
    }
    const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };

  // 1. 本机平台下经 resolveReal 兼容 8.3 / Junction / \\?\ 扩展路径与未创建子目录
  if (isWin) {
    assert.equal(
      matchDesktopProject([{ id: 'p-repo', rootPath: 'C:\\SHORTN~1\\repo' }], {
        cwd: '\\\\?\\C:\\ShortNameLong\\repo\\sub\\missing',
        resolveReal: fakeRealpath,
      })?.id,
      'p-repo',
    );
    assert.equal(
      matchDesktopProject([{ id: 'p-repo', rootPath: 'D:\\junc-to-c' }], {
        cwd: 'C:\\SHORTN~1\\repo',
        resolveReal: fakeRealpath,
      })?.id,
      'p-repo',
    );
    // 跨盘 Junction 指向同卷目标时，fallback 同名匹配不得误报异盘冲突
    assert.equal(
      matchDesktopProject([{ id: 'repo', name: 'repo', rootPath: 'D:\\junc-to-c' }], {
        cwd: 'C:\\ShortNameLong\\other\\repo',
        fallbackProjectName: 'repo',
        resolveReal: fakeRealpath,
      })?.id,
      'repo',
    );
  } else {
    assert.equal(
      matchDesktopProject([{ id: 'p-repo', rootPath: '/short-alias/repo' }], {
        cwd: '/real/long/repo/sub/missing',
        resolveReal: fakeRealpath,
      })?.id,
      'p-repo',
    );
    assert.equal(
      matchDesktopProject([{ id: 'p-repo', rootPath: '/junc-to-repo' }], {
        cwd: '/short-alias/repo',
        resolveReal: fakeRealpath,
      })?.id,
      'p-repo',
    );
  }

  // 2. 跨平台合成路径绝不误调本机 realpath（resolveRealCalls === 0）
  let syntheticRealpathCalls = 0;
  const spyRealpath = (p: string): string => {
    syntheticRealpathCalls += 1;
    return p;
  };
  if (isWin) {
    assert.equal(
      matchDesktopProject(
        [
          { id: 'posix-root', rootPath: '/' },
          { id: 'posix-repo', rootPath: '/work/repo' },
        ],
        { cwd: '/work/repo/src', platform: 'linux', resolveReal: spyRealpath },
      )?.id,
      'posix-repo',
    );
    // Windows 宿主省略 platform 时传入 POSIX 路径同样不调本机 realpath
    assert.equal(
      matchDesktopProject([{ id: 'posix-root', rootPath: '/' }], {
        cwd: '/work/repo',
        resolveReal: spyRealpath,
      })?.id,
      'posix-root',
    );
    assert.equal(syntheticRealpathCalls, 0, 'Windows 宿主对 POSIX 合成路径严禁调用本机 realpath');
  } else {
    assert.equal(
      matchDesktopProject(
        [
          { id: 'win-drive-root', rootPath: 'C:\\' },
          { id: 'win-repo', rootPath: 'C:\\Dev\\Repo' },
        ],
        { cwd: '\\\\?\\C:\\dev\\repo\\packages\\app', platform: 'win32', resolveReal: spyRealpath },
      )?.id,
      'win-repo',
    );
    // POSIX 宿主省略 platform 时传入 Windows 路径同样不调本机 realpath
    assert.equal(
      matchDesktopProject([{ id: 'win-root', rootPath: 'C:\\' }], {
        cwd: 'C:\\dev\\repo',
        resolveReal: spyRealpath,
      })?.id,
      'win-root',
    );
    assert.equal(syntheticRealpathCalls, 0, 'POSIX 宿主对 Windows 合成路径严禁调用本机 realpath');
  }

  // 3. 盘根 '/' 与 'C:/' 精确与祖先边界、部分前缀防误配与跨盘/UNC 隔离
  assert.equal(
    matchDesktopProject([{ id: 'posix-root', rootPath: '/' }], {
      cwd: '/',
      platform: 'linux',
    })?.id,
    'posix-root',
  );
  assert.equal(
    matchDesktopProject([{ id: 'posix-root', rootPath: '/' }], {
      cwd: '/repo/sub',
      platform: 'linux',
    })?.id,
    'posix-root',
  );
  assert.equal(
    matchDesktopProject([{ id: 'posix-root', rootPath: '/' }], {
      cwd: '//server/share/repo',
      platform: 'linux',
    }),
    null,
    'POSIX 盘根 / 严禁误匹配 UNC //server/share',
  );
  assert.equal(
    matchDesktopProject([{ id: 'posix-root', rootPath: '/' }], {
      cwd: 'C:/repo',
      platform: 'linux',
    }),
    null,
    'POSIX 盘根 / 严禁误匹配 Windows 盘符路径',
  );
  assert.equal(
    matchDesktopProject([{ id: 'win-c-root', rootPath: '\\\\?\\C:\\' }], {
      cwd: 'c:/',
      platform: 'win32',
    })?.id,
    'win-c-root',
  );
  assert.equal(
    matchDesktopProject([{ id: 'win-c-root', rootPath: 'C:\\' }], {
      cwd: 'C:\\Users\\demo',
      platform: 'win32',
    })?.id,
    'win-c-root',
  );
  assert.equal(
    matchDesktopProject([{ id: 'win-c-root', rootPath: 'C:\\' }], {
      cwd: 'D:\\Users\\demo',
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    matchDesktopProject([{ id: 'win-repo', rootPath: 'C:\\repo' }], {
      cwd: 'C:\\repo2\\sub',
      platform: 'win32',
    }),
    null,
    '部分前缀 C:/repo 严禁误匹配 C:/repo2',
  );
  assert.equal(
    matchDesktopProject([{ id: 'unc-share', rootPath: '\\\\srv\\share' }], {
      cwd: '\\\\srv\\share2\\sub',
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    matchDesktopProject([{ id: 'empty-unc', rootPath: '//' }], {
      cwd: '//srv/share/repo',
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    matchDesktopProject([{ id: 'empty-root', rootPath: '/' }], {
      cwd: '   ',
      platform: 'linux',
    }),
    null,
  );

  // 4. hasExplicitCrossDriveRootEvidence 经 fallbackProjectName 验证异盘/盘根/UNC 隔离与多根放行
  assert.equal(
    matchDesktopProject([{ id: 'same', name: 'same', rootPath: '/' }], {
      cwd: 'C:\\work\\same',
      fallbackProjectName: 'same',
      platform: 'win32',
    }),
    null,
    'POSIX 盘根 / 与 Windows C: 存在明确异盘证据，禁止同名兜底',
  );
  assert.equal(
    matchDesktopProject([{ id: 'same', name: 'same', rootPath: 'C:\\' }], {
      cwd: 'D:\\work\\same',
      fallbackProjectName: 'same',
      platform: 'win32',
    }),
    null,
    'C:/ 与 D:/ 存在明确异盘证据，禁止同名兜底',
  );
  assert.equal(
    matchDesktopProject([{ id: 'same', name: 'same', rootPath: '\\\\srv\\share\\same' }], {
      cwd: 'C:\\work\\same',
      fallbackProjectName: 'same',
      platform: 'win32',
    }),
    null,
    'UNC 根与本地盘符存在明确异盘证据，禁止同名兜底',
  );
  assert.equal(
    matchDesktopProject([{ id: 'same', name: 'same', roots: ['C:\\other', 'D:\\alt'] }], {
      cwd: 'D:\\work\\same',
      fallbackProjectName: 'same',
      platform: 'win32',
    })?.id,
    'same',
    '候选多根包含同卷 D: 时允许同名兜底',
  );

  // 5. 跨平台合成路径越过 Windows 盘根 `..` 必须钳位盘根保盘符（严禁丢盘符致异盘误配）且零本机 realpath
  let clampRealpathCalls = 0;
  const clampSpy = (p: string): string => {
    clampRealpathCalls += 1;
    return p;
  };
  assert.equal(
    matchDesktopProject([{ id: 'c-same', name: 'same', rootPath: 'C:/../same' }], {
      cwd: 'D:/../same/sub',
      fallbackProjectName: 'same',
      platform: 'win32',
      resolveReal: clampSpy,
    }),
    null,
    'C:/../same 与 D:/../same/sub 必须保留各自盘符并拒绝异盘祖先匹配与同名兜底',
  );
  assert.equal(
    matchDesktopProject([{ id: 'c-same', name: 'same', rootPath: 'C:/../same' }], {
      cwd: 'C:/../same/sub',
      platform: 'win32',
      resolveReal: clampSpy,
    })?.id,
    'c-same',
    '同盘 C:/../same/sub 钳位盘根后必须正确命中 C:/same',
  );
  if (!isWin) {
    assert.equal(clampRealpathCalls, 0, 'POSIX 宿主对 Windows 合成盘根越界路径严禁调用本机 realpath');
  }
});
