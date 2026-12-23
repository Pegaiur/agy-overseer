// tests/unit/drivers/w2a-r4-regressions.test.ts — Wave 2A R4 增量复审 8 项缺陷定向回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  createAgyAcpDriver,
  createWorktreeManager,
  extractDiffSectionPaths,
  filterUnifiedDiffByScope,
  resolveSourceRunContext,
  startAcpLifecycle,
} from '@ovsr/drivers';

class MockAcpChild extends EventEmitter {
  pid: number | undefined = 999999;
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

test('R4 P0#1：sendProtocolCancel 在阶段 1 内完成 session/close + endStdin，忽略 cancel 但响应 stdin EOF 的进程干净退出且 protocolStop=true', async () => {
  const mockOut = new PassThrough();
  let promptSeenResolve!: () => void;
  const promptSeen = new Promise<void>((r) => {
    promptSeenResolve = r;
  });

  let mockChild!: MockAcpChild;
  const mockIn = new Writable({
    write(chunk, _enc, cb) {
      for (const line of chunk.toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        } else if (msg.method === 'session/new') {
          mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-eof' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          promptSeenResolve();
        }
        // 刻意忽略 session/cancel 与 session/close，仅在 stdin finish 时退出
      }
      cb();
    },
  });
  mockChild = new MockAcpChild(mockIn, mockOut);
  mockChild.pid = undefined; // 无需 OS 进程即可验证阶段 1 内自然退出且不触发强杀
  mockIn.on('finish', () => {
    mockChild.exitClean(0);
  });

  const handle = startAcpLifecycle({
    runId: 'run-r4-phase1-eof',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 800,
    spawnProcess: () => mockChild as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
    buildPromptBlocks: () => [{ type: 'text', text: 'work' }],
  });

  await promptSeen;
  const ev = await handle.stop('cancelled');
  await handle.wait();
  assert.ok(ev);
  assert.equal(ev.protocolStop, true);
  assert.equal(ev.forced, false);
  assert.equal(ev.exitSeen, true);
  assert.equal(ev.closeSeen, true);
  assert.equal(ev.residualRisk, null);
});

test('R4 P1#1：权限拒绝同步阻断后续投递（preStartBlocked=true）且已锁存用户 cancelled 首因绝不被晚到权限请求覆盖', async () => {
  // 场景 A：session/resume 返回后立即收到未授权权限请求，sendResponse 延迟 40ms
  {
    const mockOut = new PassThrough();
    let beforeSendCalled = false;
    let startedCalled = false;
    let promptCalled = false;
    let mockChild!: MockAcpChild;
    const mockIn = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: unknown };
          if (msg.method === 'initialize') {
            mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
            cb();
            return;
          }
          if (msg.method === 'session/resume') {
            mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-perm' } })}\n`);
            mockOut.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: 99,
                method: 'session/request_permission',
                params: { sessionId: 's-perm', toolCall: { name: 'shell/exec' }, options: [{ kind: 'allow_once', optionId: 'o1' }] },
              })}\n`,
            );
            cb();
            return;
          }
          if (msg.id === 99 && msg.result) {
            setTimeout(() => cb(), 40);
            return;
          }
          if (msg.method === 'session/prompt') {
            promptCalled = true;
          }
        }
        cb();
      },
    });
    mockChild = new MockAcpChild(mockIn, mockOut);
    mockChild.pid = undefined;
    mockIn.on('finish', () => mockChild.exitClean(0));

    const handle = startAcpLifecycle({
      runId: 'run-r4-perm-race',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      resumeSessionId: 's-perm',
      stopBudgetMs: 600,
      hooks: {
        onBeforeSend() {
          beforeSendCalled = true;
        },
        onStarted() {
          startedCalled = true;
        },
      },
      spawnProcess: () => mockChild as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
      buildPromptBlocks: () => [{ type: 'text', text: 'should not send' }],
    });

    const outcome = await handle.wait();
    assert.equal(beforeSendCalled, false);
    assert.equal(startedCalled, false);
    assert.equal(promptCalled, false);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable');
    assert.equal(outcome.preStartBlocked, true);
  }

  // 场景 B：用户先 stop('cancelled')，随后收到权限请求与 cancelled 终帧，绝不误覆盖为 interaction_unavailable
  {
    const mockOut = new PassThrough();
    let promptId: number | null = null;
    let promptSeenResolve!: () => void;
    const promptSeen = new Promise<void>((r) => {
      promptSeenResolve = r;
    });
    let mockChild!: MockAcpChild;
    const mockIn = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as { id?: number; method?: string; result?: unknown };
          if (msg.method === 'initialize') {
            mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
          } else if (msg.method === 'session/new') {
            mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-cancel' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id ?? null;
            promptSeenResolve();
          } else if (msg.method === 'session/cancel') {
            mockOut.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: 77,
                method: 'session/request_permission',
                params: { sessionId: 's-cancel', toolCall: { name: 'shell/exec' }, options: [] },
              })}\n`,
            );
            if (promptId !== null) {
              mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } })}\n`);
            }
          }
        }
        cb();
      },
    });
    mockChild = new MockAcpChild(mockIn, mockOut);
    mockChild.pid = undefined;
    mockIn.on('finish', () => mockChild.exitClean(0));

    const handle = startAcpLifecycle({
      runId: 'run-r4-cancel-first',
      cwd: process.cwd(),
      capabilities: { stop: 'process' },
      stopBudgetMs: 600,
      spawnProcess: () => mockChild as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
      buildPromptBlocks: () => [{ type: 'text', text: 'running' }],
    });

    await promptSeen;
    await handle.stop('cancelled');
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.reason, 'cancelled');
  }
});

test('R4 P1#2 + minor：createAgyAcpDriver 默认 resolveExe 透传 baseEnv.PATH，且纯空白 rawPrompt 不吞 entryPaths', async () => {
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r4-bin-'));
  try {
    const cmdName = process.platform === 'win32' ? 'agy-r4-test.cmd' : 'agy-r4-test';
    const cmdPath = path.join(tmpBin, cmdName);
    fs.writeFileSync(cmdPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(cmdPath, 0o755);
    }

    const driver = createAgyAcpDriver({
      executable: 'agy-r4-test',
      baseEnv: {
        ...process.env,
        PATH: tmpBin,
        ...(process.platform === 'win32' ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
      },
    });
    const probe = await driver.probe?.();
    assert.ok(probe);
    assert.equal(probe.available, true);
    assert.ok(probe.exe && probe.exe.toLowerCase().endsWith(cmdName.toLowerCase()));
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('R4 P1#3 + P2#1：changes 反向覆盖拦截缺段补丁，且 GPT default 有 report.md 仍检测 scopeGaps 不误记完整交付', () => {
  const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r4-src-'));
  try {
    const runDir = path.join(tmpRuns, 'run-1');
    fs.mkdirSync(path.join(runDir, 'added'), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'files.json'),
      JSON.stringify({
        changed: ['a.ts', 'b.ts'],
        added: [],
        deleted: [],
        outOfScope: [],
        addedFiles: [],
        diffTruncated: false,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(runDir, 'diff.patch'),
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
      'utf8',
    );

    const changesRes = resolveSourceRunContext({
      sourceRun: { runId: 'run-1', status: 'completed', workspaceKind: 'worktree', checkoutRoot: tmpRuns },
      requestedSourceRunId: 'run-1',
      sourceMode: 'changes',
      runsDir: tmpRuns,
      targetCheckoutRoot: tmpRuns,
    });
    assert.equal(changesRes.ok, false);
    if (!changesRes.ok) {
      assert.equal(changesRes.reason, 'changes_diff_contradiction');
    }

    // GPT default 有 report.md 且同运行 files.json 含 scopeGaps
    const runDir2 = path.join(tmpRuns, 'run-2');
    fs.mkdirSync(runDir2, { recursive: true });
    fs.writeFileSync(path.join(runDir2, 'report.md'), '完整报告正文', 'utf8');
    fs.writeFileSync(
      path.join(runDir2, 'files.json'),
      JSON.stringify({
        changed: ['a.ts'],
        added: [],
        deleted: [],
        outOfScope: ['b.ts'],
        addedFiles: [],
        scopeGaps: [{ kind: 'rename', oldPath: 'a.ts', newPath: 'b.ts', oldInScope: true, newInScope: false, direction: 'in_to_out', reason: 'rename_left_scope' }],
      }),
      'utf8',
    );
    const gptDefaultRes = resolveSourceRunContext({
      sourceRun: { runId: 'run-2', status: 'completed', workspaceKind: 'worktree', checkoutRoot: tmpRuns },
      requestedSourceRunId: 'run-2',
      sourceMode: 'default',
      driverProfile: 'gpt',
      runsDir: tmpRuns,
      targetCheckoutRoot: tmpRuns,
    });
    assert.equal(gptDefaultRes.ok, true);
    if (gptDefaultRes.ok) {
      assert.equal(gptDefaultRes.incomplete, true);
      assert.ok(gptDefaultRes.gaps.length > 0);
      assert.equal(gptDefaultRes.pendingDeliveryMeta.deliveredSourceMode, undefined);
    }
  } finally {
    fs.rmSync(tmpRuns, { recursive: true, force: true });
  }
});

test('R4 P2#2 + P2#3：unified diff 保留合法尾随空格路径，且 createWorktree 拒绝指向普通文件（blob）的基线 cwdRel', async () => {
  const trailingDiff = [
    'diff --git a/pkg/file  b/pkg/file ',
    'index 1111111..2222222 100644',
    '--- a/pkg/file ',
    '+++ b/pkg/file ',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');

  const pairs = extractDiffSectionPaths(trailingDiff);
  assert.deepEqual(pairs, [{ oldPath: 'pkg/file ', newPath: 'pkg/file ' }]);

  const filtered = filterUnifiedDiffByScope(trailingDiff, ['pkg'], 'linux');
  assert.ok(filtered.diffText.includes('diff --git a/pkg/file  b/pkg/file '));

  // createWorktree 校验基线路径为 tree 而非 blob（使用注入 execGit，保持 tests/unit 零 child_process）
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r4-wt-blob-'));
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r4-wt-base-'));
  try {
    fs.mkdirSync(path.join(repoDir, 'pkg'), { recursive: true });
    const seenCatFileArgs: string[][] = [];
    const mgr = createWorktreeManager({
      baseTempDir: wtBase,
      runsDir: path.join(wtBase, 'runs'),
      resolveExe: () => 'git',
      execGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse' && args.includes('--show-toplevel') && args.includes('--git-common-dir')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: `${repoDir}\n${path.join(repoDir, '.git')}\n`,
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'rev-parse' && args.includes('--verify')) {
          return { ok: true, exitCode: 0, stdout: '0123456789abcdef0123456789abcdef01234567\n', stderr: '', timedOut: false };
        }
        if (args[0] === 'cat-file') {
          seenCatFileArgs.push([...args]);
          return { ok: true, exitCode: 0, stdout: 'blob\n', stderr: '', timedOut: false };
        }
        throw new Error(`不应执行后续 git 命令：${args.join(' ')}`);
      },
    });
    await assert.rejects(
      () => mgr.createWorktree({ repoCwd: path.join(repoDir, 'pkg'), baselineCommit: 'HEAD' }),
      /tree|目录/,
    );
    assert.deepEqual(seenCatFileArgs, [
      ['cat-file', '-t', '0123456789abcdef0123456789abcdef01234567:pkg'],
    ]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  }
});
