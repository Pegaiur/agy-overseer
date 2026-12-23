// tests/unit/drivers/acp-rework3-regressions.test.ts — Wave 2A 第三轮 12 项定向返工全量单元测试回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  AcpTransport,
  computeTempGeminiDir,
  createAgyAcpDriver,
  filterUnifiedDiffByScope,
  normalizeCwdRel,
  resolveSourceRunContext,
  startAcpLifecycle,
} from '@ovsr/drivers';

class MockChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;

  constructor(stdin: Writable, stdout: PassThrough) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = new PassThrough();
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

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

test('P0#1/#2 & P2#7/#8 回归：close 后滞后 EPIPE 不崩溃、prompt 前退出快失败不假记账、单调时钟免疫回拨与 blocked 后仍锁存 endTurnReceived', async () => {
  // 1. AcpTransport.close() 后滞后 stdin error 事件安全吸收，绝不触发 uncaughtException
  const stdin1 = new Writable({ write(_c, _e, cb) { cb(); } });
  const stdout1 = new PassThrough();
  let forwardedErrors = 0;
  const transport1 = new AcpTransport({
    stdin: stdin1,
    stdout: stdout1,
    onStdinError: () => {
      forwardedErrors += 1;
    },
  });
  transport1.close();
  assert.doesNotThrow(() => {
    stdin1.emit('error', new Error('EPIPE after close'));
  });
  assert.equal(forwardedErrors, 0, 'transport 关闭后不应向业务回调转发错误，但必须吸收避免崩溃');

  // 2. 子进程在 onBeforeSend 期间退出：绝不调 onStarted、绝不落交付元数据、快速失败不挂死至 30 分钟 deadlineAt
  const out2 = new PassThrough();
  let child2!: MockChild;
  const in2 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/new') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-exit' } })}\n`);
      }
      cb();
    },
  });
  child2 = new MockChild(in2, out2);
  let startedCalled = false;
  const tStart = Date.now();
  const h2 = startAcpLifecycle({
    runId: 'r-exit-before-prompt',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    deadlineAt: Date.now() + 30_000,
    stopBudgetMs: 500,
    pendingDeliveryMeta: { deliveredReplyPostIds: [42] },
    hooks: {
      onBeforeSend: () => {
        child2.exitWith(1);
      },
      onStarted: () => {
        startedCalled = true;
      },
    },
    spawnProcess: () => child2 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'never sent' }],
  });
  const o2 = await h2.wait();
  assert.ok(Date.now() - tStart < 1_000, '子进程提前退出必须快速失败而非挂死至 deadlineAt');
  assert.equal(startedCalled, false, '子进程已退出严禁调用 onStarted');
  assert.equal('deliveredReplyPostIds' in (o2.bindingPatch ?? {}), false, '严禁假记账交付元数据');
  assert.equal(o2.status, 'failed');
  assert.equal(o2.reason, 'child_exited_before_send');

  // 3. onStarted 先抛错随后收到真实 end_turn -> 仲裁保留 blocked/start_record_failed 同时如实锁存 endTurnReceived=true
  const out3 = new PassThrough();
  let child3!: MockChild;
  let promptId3: number | null = null;
  const in3 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out3.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/new') {
        out3.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-et' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        promptId3 = msg.id ?? null;
        // 延迟 40ms 才返回 end_turn（晚于 onStarted 立即抛错）
        setTimeout(() => {
          if (promptId3 !== null) {
            out3.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId3, result: { stopReason: 'end_turn' } })}\n`);
          }
        }, 40);
      } else if (msg.method === 'session/close') {
        out3.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        setTimeout(() => child3.exitWith(0), 5);
      }
      cb();
    },
  });
  child3 = new MockChild(in3, out3);
  const h3 = startAcpLifecycle({
    runId: 'r-blocked-then-endturn',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 1_000,
    hooks: {
      onStarted: () => {
        throw new Error('markStarted boom');
      },
    },
    spawnProcess: () => child3 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  const o3 = await h3.wait();
  assert.equal(o3.status, 'blocked');
  assert.equal(o3.reason, 'start_record_failed');
  assert.equal(h3.endTurnReceived, true, '即使已有 blockedReason，真实 end_turn 到达仍须如实锁存');
  assert.equal(o3.endTurnReceived, true);

  // 4. 停稳预算使用单调时钟：wall-clock 回拨 5 秒绝不拉长 100ms 停稳预算
  let wallClock = 1_700_000_000_000;
  let releaseBound!: () => void;
  const hangBound = new Promise<void>((r) => {
    releaseBound = r;
  });
  const hMono = startAcpLifecycle({
    runId: 'r-mono-clock',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 100,
    now: () => {
      wallClock -= 5_000; // 每次查询 wall-clock 均大幅回拨
      return wallClock;
    },
    hooks: { onBound: () => hangBound },
    spawnProcess: () => new MockChild(new Writable({ write(_c, _e, cb) { cb(); } }), new PassThrough()) as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  const monoStart = performance.now();
  await hMono.stop('cancelled');
  const monoElapsed = performance.now() - monoStart;
  assert.ok(monoElapsed < 300, `wall-clock 回拨不得拉伸 100ms 单调停稳预算，实际 ${monoElapsed}ms`);
  releaseBound();
  await hMono.wait();
});

test('P1#4/#6/#10/#11/#12 回归：Junction 跨 Run/成员拦截、changes diff 范围矛盾、GPT default 纯新增、绝对 cwdRel、emoji 引号路径与非法 entryPaths 不建空目录', async () => {
  // 1. normalizeCwdRel 拒绝绝对路径 /pkg、/、\pkg、C:/pkg
  for (const bad of ['/pkg', '/', '\\pkg', 'C:/pkg']) {
    assert.throws(
      () => normalizeCwdRel(bad),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `应拒绝绝对形式 cwdRel: ${bad}`,
    );
  }

  // 2. unquoteGitPath 带引号路径中的 4 字节 emoji 不切裂代理对
  const emojiDiff = [
    'diff --git "a/pkg/a\\"😀.ts" "b/pkg/a\\"😀.ts"',
    '--- "a/pkg/a\\"😀.ts"',
    '+++ "b/pkg/a\\"😀.ts"',
    '@@ -1 +1 @@',
    '-1',
    '+2',
  ].join('\n');
  const emojiFiltered = filterUnifiedDiffByScope(emojiDiff, ['pkg'], 'win32');
  assert.ok(emojiFiltered.diffText.includes('😀'));
  assert.equal(emojiFiltered.scopeGaps.length, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r3-reg-'));
  try {
    const runsDir = path.join(dir, 'runs-v4');

    // 3. changes 清单声明 pkg/a.ts，但 diff.patch 含 outOfScope 的 else/b.ts -> 必须阻断 changes_diff_contradiction
    const badDiffDir = path.join(runsDir, 'run-out-diff');
    fs.mkdirSync(badDiffDir, { recursive: true });
    fs.writeFileSync(
      path.join(badDiffDir, 'diff.patch'),
      'diff --git a/else/b.ts b/else/b.ts\n--- a/else/b.ts\n+++ b/else/b.ts\n@@ -1 +1 @@\n-x\n+y\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(badDiffDir, 'files.json'),
      JSON.stringify({
        changed: ['pkg/a.ts'],
        added: [],
        deleted: [],
        outOfScope: ['else/b.ts'],
        addedFiles: [],
      }),
      'utf8',
    );
    const diffMismatch = resolveSourceRunContext({
      sourceRun: { runId: 'run-out-diff', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir,
    });
    assert.equal(diffMismatch.ok, false);
    if (!diffMismatch.ok) {
      assert.equal(diffMismatch.reason, 'changes_diff_contradiction');
    }

    // 4. GPT default 无 report.md 但有合规纯新增归档 -> 放行并记账 deliveredSourceMode: 'default'
    const gptAddDir = path.join(runsDir, 'run-gpt-pure-add');
    fs.mkdirSync(path.join(gptAddDir, 'added'), { recursive: true });
    const addedFile = path.join(gptAddDir, 'added', 'pure.ts');
    fs.writeFileSync(addedFile, 'export const pure = 1;\n', 'utf8');
    fs.writeFileSync(path.join(gptAddDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(gptAddDir, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['pure.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [
          {
            path: 'pure.ts',
            frozenPath: addedFile,
            truncated: false,
            bytes: Buffer.byteLength('export const pure = 1;\n', 'utf8'),
          },
        ],
      }),
      'utf8',
    );
    const gptDefault = resolveSourceRunContext({
      sourceRun: { runId: 'run-gpt-pure-add', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'default',
      driverProfile: 'gpt',
      runsDir,
    });
    assert.equal(gptDefault.ok, true);
    if (gptDefault.ok) {
      assert.equal(gptDefault.mode, 'default');
      assert.equal(gptDefault.pendingDeliveryMeta.deliveredSourceRunId, 'run-gpt-pure-add');
      assert.equal(gptDefault.pendingDeliveryMeta.deliveredSourceMode, 'default');
    }

    // 5. 跨 Run 串读与真实 OS Junction/Symlink 归属校验拦截
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const existingJunctionDir = path.join(repoRoot, 'node_modules', '@ovsr', 'protocol');
    const runJ1 = path.join(runsDir, 'run-j1');
    const runJ2 = path.join(runsDir, 'run-j2');
    fs.mkdirSync(runJ1, { recursive: true });
    fs.mkdirSync(path.join(runJ2, 'added'), { recursive: true });
    fs.writeFileSync(path.join(runJ2, 'added', 'secret.ts'), 'SECRET_RUN2', 'utf8');

    let junctionCreated = false;
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(path.join(runJ2, 'added'), path.join(runJ1, 'added'), linkType);
      junctionCreated = true;
    } catch {
      // Windows 沙盒禁止临时创建 Junction 时回退校验跨 Run frozenPath + 既有真实 pnpm Junction
    }

    fs.writeFileSync(path.join(runJ1, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(runJ1, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['secret.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [
          {
            path: 'secret.ts',
            frozenPath: junctionCreated
              ? path.join(runJ1, 'added', 'secret.ts')
              : path.join(runJ2, 'added', 'secret.ts'),
            truncated: false,
            bytes: Buffer.byteLength('SECRET_RUN2', 'utf8'),
          },
        ],
      }),
      'utf8',
    );
    const juncRes = resolveSourceRunContext({
      sourceRun: { runId: 'run-j1', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir,
    });
    assert.equal(juncRes.ok, false, 'run1/added 指向 run2/added 或跨 Run frozenPath 必须被拦截');

    // 使用仓内真实 OS Junction（node_modules/@ovsr/protocol -> packages/protocol）核验目录联接拦截
    const realJunctionArchive = resolveSourceRunContext({
      sourceRun: { runId: 'protocol', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir: path.join(repoRoot, 'node_modules', '@ovsr'),
    });
    assert.equal(realJunctionArchive.ok, false);
    if (!realJunctionArchive.ok) {
      assert.equal(realJunctionArchive.reason, 'changes_archive_escape');
    }

    const wtBase = path.join(dir, 'wt-base');
    fs.mkdirSync(path.join(wtBase, 'gemini-case-c1-m2'), { recursive: true });
    let memberJunction = false;
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(
        path.join(wtBase, 'gemini-case-c1-m2'),
        path.join(wtBase, 'gemini-case-c1-m1'),
        linkType,
      );
      memberJunction = true;
    } catch {
      // 沙盒无法新建 Junction 时使用既有真实 OS Junction 验证
    }
    const juncDriver = createAgyAcpDriver({ baseTempDir: wtBase });
    const juncAgyOut = await (
      await juncDriver.start({
        runId: 'run-junc-m1',
        instanceId: 'sc-1',
        caseId: 'c1',
        segment: 1,
        memberId: 'm1',
        role: 'author',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        brief: 'hi',
        ephemeralTriState: 'unspecified',
        cwd: dir,
        memberSlot: 1,
        keepSessionDir: true,
        resumeSessionId: 's-old',
        ...(memberJunction ? {} : { sessionDir: existingJunctionDir }),
      })
    ).wait();
    assert.equal(juncAgyOut.status, 'blocked');
    assert.equal(juncAgyOut.reason, 'resume_failed');
    assert.equal(juncAgyOut.preStartBlocked, true);

    // 6. 非法 entryPaths 预校验前移至 mkdirSync 之前，不遗留空 gemini-<runId> 临时目录
    const expectedTemp = computeTempGeminiDir(wtBase, 'run-bad-entry');
    await assert.rejects(
      () =>
        juncDriver.start({
          runId: 'run-bad-entry',
          instanceId: 'sc-1',
          caseId: 'c1',
          segment: 1,
          memberId: 'm1',
          role: 'author',
          adapter: 'agy-acp',
          purpose: 'implement',
          access: 'write',
          brief: 'hi',
          ephemeralTriState: 'unspecified',
          cwd: dir,
          entryPaths: ['../escape.md'],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    assert.equal(fs.existsSync(expectedTemp), false, '非法 entryPaths 抛错前绝不可创建空临时目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
