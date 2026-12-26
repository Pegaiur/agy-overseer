// tests/unit/drivers/debt-audit-regressions.test.ts — 8.3/规范路径、驱动探测超时分类、Wire 尾步、归档路径边界与有界读取回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { DriverStartContextPort } from '@ovsr/protocol';
import {
  AgyWireUsageTracker,
  collectCodexFinalReport,
  computePersistentGeminiDir,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
  createWorktreeManager,
  isCodexThreadBusy,
  prepareCaseContext,
  resolveSourceRunContext,
} from '@ovsr/drivers';
import {
  buildCodexCompletedOutcome,
  extractMatchedCodexTurnReadback,
  finalizeCodexSessionOutcome,
  resolveCodexNonCompletedOutcome,
  settleCodexTurnAfterLoop,
} from '../../../packages/drivers/src/codex-gpt-outcome.ts';
import { buildCodexCompletedOutcome as reexportedBuildCodexCompletedOutcome } from '../../../packages/drivers/src/codex-gpt-connection.ts';
import { readBoundedUtf8FileSync } from '../../../packages/drivers/src/source-context-helpers.ts';
import { realpathSafe } from '@ovsr/platform';

test('computePersistentGeminiDir 对尚未创建的 baseTempDir 自动沿祖先 realpathSafe 展开规范路径', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-canon-base-'));
  try {
    const missingSub = path.join(root, 'nested', 'not-created-yet');
    const dir = computePersistentGeminiDir(missingSub, 'case-abc', 2);
    const expectedPrefix = path.join(realpathSafe(root), 'nested', 'not-created-yet');
    assert.equal(dir, path.join(expectedPrefix, 'gemini-case-case-abc-m2'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agy-acp 与 codex-gpt probe 遇 resolveExe 超时/中止时报 ETIMEDOUT/ABORTED + *_probe_failed，绝不误报未安装', async () => {
  const agyTimeoutDriver = createAgyAcpDriver({
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: true, aborted: false });
      return null;
    },
  });
  const agyRes = await agyTimeoutDriver.probe!();
  assert.equal(agyRes.available, false);
  assert.equal(agyRes.reason, 'ETIMEDOUT');
  assert.deepEqual(agyRes.warnings, ['agy_probe_failed']);

  const agyMissingDriver = createAgyAcpDriver({
    resolveExe: () => null,
  });
  const agyMissing = await agyMissingDriver.probe!();
  assert.equal(agyMissing.available, false);
  assert.equal(agyMissing.reason, 'executable_not_found');
  assert.deepEqual(agyMissing.warnings, ['agy_not_installed']);

  const codexAbortDriver = createCodexGptDriver({
    resolveExe: () => {
      const err = new Error('aborted') as NodeJS.ErrnoException;
      err.code = 'ABORT_ERR';
      throw err;
    },
  });
  const codexRes = await codexAbortDriver.probe!();
  assert.equal(codexRes.available, false);
  assert.equal(codexRes.reason, 'ABORTED');
  assert.deepEqual(codexRes.warnings, ['codex_probe_failed']);
});

test('AgyWireUsageTracker 终帧存在未观测尾步（含 trusted 缺失字段而终帧为正值）时省略 cacheDropCount，不误报 0', () => {
  const wrapUpdate = (turnUsage: Record<string, number>) => ({
    sessionUpdate: 'usage_update',
    _meta: { antigravity: { turnUsage } },
  });

  // 场景 1：2 步已观测（零掉缓存）但终帧出现未观测尾步（outputTokens 在 trusted 缺失、终帧首次为正值）
  const t1 = new AgyWireUsageTracker();
  t1.observeUpdate(wrapUpdate({ inputTokens: 1000, cachedReadTokens: 800, totalTokens: 1000 }));
  t1.observeUpdate(wrapUpdate({ inputTokens: 1500, cachedReadTokens: 1200, totalTokens: 1500 }));
  const s1 = t1.finalize({ inputTokens: 1500, cachedReadTokens: 1200, outputTokens: 250, totalTokens: 1750 });
  assert.ok(s1);
  assert.equal(s1.source, 'acp_wire');
  assert.equal(s1.steps, 2);
  assert.equal(s1.cacheDropCount, undefined, '存在未观测尾步时绝不可误报 cacheDropCount: 0');

  // 场景 2：已观测到真实正数掉缓存 + 存在未观测尾步 -> 保留已证实正数计数
  const t2 = new AgyWireUsageTracker();
  t2.observeUpdate(wrapUpdate({ inputTokens: 1000, cachedReadTokens: 800, outputTokens: 50 }));
  t2.observeUpdate(wrapUpdate({ inputTokens: 1500, cachedReadTokens: 800, outputTokens: 100 })); // dIn=500, dCached=0 -> drop=1
  const s2 = t2.finalize({ inputTokens: 2000, cachedReadTokens: 800, outputTokens: 200 });
  assert.ok(s2);
  assert.equal(s2.cacheDropCount, 1);
});

test('buildCodexCompletedOutcome 严格拦截非法 runId 与路径穿越，失败降级 failed/artifact_write_failed 并保原态诊断', () => {
  assert.equal(reexportedBuildCodexCompletedOutcome, buildCodexCompletedOutcome);
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-codex-report-'));
  try {
    for (const badId of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'bad\x00id']) {
      const outcome = buildCodexCompletedOutcome({
        runId: badId,
        runsDir,
        reportText: 'hello world',
        effectiveEphemeral: false,
        threadId: null,
        bindingPatch: {},
      });
      assert.equal(outcome.status, 'failed', `badId=${JSON.stringify(badId)} 必须被拒绝`);
      assert.equal(outcome.reason, 'artifact_write_failed');
      assert.equal(outcome.result?.['originalStatus'], 'completed');
      assert.equal(outcome.result?.['originalReason'], 'completed');
      assert.equal('artifactWriteFailed' in (outcome.result ?? {}), false);
      assert.ok(outcome.message && outcome.message.includes('report.md'));
    }

    const okOutcome = buildCodexCompletedOutcome({
      runId: 'run-safe-1',
      runsDir,
      reportText: 'safe report body',
      effectiveEphemeral: false,
      threadId: null,
      bindingPatch: {},
    });
    assert.equal(okOutcome.status, 'completed');
    assert.equal(fs.readFileSync(path.join(runsDir, 'run-safe-1', 'report.md'), 'utf8'), 'safe report body');
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test('readBoundedUtf8FileSync 有界读取与 resolveReplyBody / resolveSourceRunContext 拒绝越界报告路径', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-bounded-src-'));
  const runsDir = path.join(root, 'runs');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  try {
    const bigFile = path.join(runsDir, 'big.txt');
    fs.writeFileSync(bigFile, '你好世界'.repeat(100), 'utf8');
    const bounded = readBoundedUtf8FileSync(bigFile, 10);
    assert.equal(bounded.truncated, true);
    assert.ok(Buffer.byteLength(bounded.text, 'utf8') <= 10);

    const secretFile = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');

    const caseCtx = prepareCaseContext({
      caseRecord: { caseId: 'c-escape', template: 'consult', segment: 1, brief: 'brief' },
      replies: [{ id: 7, fromMember: 'c1', payload: { reportPath: secretFile } }],
      runsDir,
    });
    assert.equal(caseCtx.incomplete, true);
    assert.equal(caseCtx.gaps.some((g) => /越界|符号链接/.test(g)), true);
    assert.equal(caseCtx.sections.join('\n').includes('TOP_SECRET'), false);

    // freezeDelivery 拒绝非法 runId（路径穿越）
    const wtMgr = createWorktreeManager({
      baseTempDir: path.join(root, 'wt'),
      runsDir,
      execGit: async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }),
    });
    await assert.rejects(
      () =>
        wtMgr.freezeDelivery({
          runId: '../escape-run',
          worktreePath: root,
          baselineCommit: '0'.repeat(40),
          runsDir,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_INPUT',
    );

    const srcRes = resolveSourceRunContext({
      sourceRun: {
        runId: 'run-ext',
        status: 'completed',
        reportPath: secretFile,
      },
      sourceMode: 'default',
      driverProfile: 'acp',
      runsDir,
    });
    assert.equal(srcRes.ok, false);
    if (!srcRes.ok) {
      assert.equal(srcRes.reason, 'source_report_escape');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R1-P1#5：hermes-acp 探测超时绝不降级为 not_installed；agy-acp 启动解析超时阻断且零 spawn', async () => {
  const hermesTimeout = createHermesAcpDriver({
    resolveExe: (opts) => {
      opts?.onTimeout?.({ timedOut: true, aborted: false });
      return null;
    },
  });
  const hermesRes = await hermesTimeout.probe!();
  assert.equal(hermesRes.available, false);
  assert.equal(hermesRes.reason, 'ETIMEDOUT');
  assert.deepEqual(hermesRes.warnings, ['hermes_probe_failed']);

  let spawnCount = 0;
  const agyStartTimeout = createAgyAcpDriver({
    resolveExe: (_cmd, opts) => {
      opts?.onTimeout?.({ timedOut: true, aborted: false });
      return null;
    },
    spawnFn: (() => {
      spawnCount += 1;
      throw new Error('should never spawn on resolveExe timeout');
    }) as never,
  });
  const handle = await agyStartTimeout.start({
    runId: 'run-agy-timeout-start',
    caseId: 'case-agy-timeout-start',
    segment: 1,
    instanceId: 'sc-test',
    memberId: 'm1',
    role: 'worker',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'read',
    cwd: process.cwd(),
    brief: 'brief',
    ephemeralTriState: 'unspecified',
  });
  const outcome = await handle.wait();
  assert.equal(spawnCount, 0, 'resolveExe 超时时绝不可回落裸命令调用 spawn');
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'ETIMEDOUT');
  assert.equal(outcome.preStartBlocked, true);
  assert.deepEqual((outcome.result as { warnings?: string[] } | undefined)?.warnings, ['agy_probe_failed']);
});

test('R1-P2#7：WorktreeManager 对非规范路径/短路径别名基目录统一展开 realpathSafe 并与持久 AGY 目录基路径一致', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-wt-alias-'));
  const realBase = path.join(root, 'LongCanonicalBaseDirectoryName');
  fs.mkdirSync(realBase, { recursive: true });
  try {
    // 1) 验证 realpathSafe 在 Windows 8.3 短路径 + 尚未创建子目录场景下沿祖先展开规范路径
    const expandedShort = realpathSafe(
      path.join('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp', 'agy-overseer-next-worktrees'),
      (p) => {
        if (p.toUpperCase().endsWith('\\TEMP')) return 'C:\\Users\\runneradmin\\AppData\\Local\\Temp';
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    );
    assert.equal(
      expandedShort,
      path.join('C:\\Users\\runneradmin\\AppData\\Local\\Temp', 'agy-overseer-next-worktrees'),
    );

    // 2) 真实文件系统别名（Windows 大小写非规范别名走真实 realpathSync.native，POSIX 走目录符号链接）
    let aliasBase: string;
    if (process.platform === 'win32') {
      aliasBase = path.join(root, 'longcanonicalbasedirectoryname');
    } else {
      aliasBase = path.join(root, 'ALIAS_LINK');
      fs.symlinkSync(realBase, aliasBase, 'dir');
    }
    const nestedAlias = path.join(aliasBase, 'worktrees-not-yet-created');
    const canonicalExpected = path.join(realpathSafe(realBase), 'worktrees-not-yet-created');
    const recordedWorktreeArgs: string[][] = [];

    const wtMgr = createWorktreeManager({
      baseTempDir: nestedAlias,
      runsDir: path.join(root, 'runs'),
      execGit: async (_cwd, args) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          recordedWorktreeArgs.push([...args]);
          const targetDir = args[3]!;
          fs.mkdirSync(targetDir, { recursive: true });
          return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        }
        if (args.includes('--show-toplevel')) {
          return { ok: true, stdout: `${realBase}\n${path.join(realBase, '.git')}\n`, stderr: '', exitCode: 0 };
        }
        if (args[0] === 'rev-parse' && args.includes('HEAD')) {
          return { ok: true, stdout: `${'a'.repeat(40)}\n`, stderr: '', exitCode: 0 };
        }
        if (args[0] === 'status') {
          return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        }
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(wtMgr.baseTempDir, canonicalExpected);
    assert.notEqual(wtMgr.baseTempDir, nestedAlias, '必须通过 realpathSafe 展开非规范路径别名');
    assert.equal(
      path.dirname(computePersistentGeminiDir(nestedAlias, 'case-1', 1)),
      wtMgr.baseTempDir,
      'WorktreeManager 与 computePersistentGeminiDir 必须展开到同一规范基目录',
    );

    const created = await wtMgr.createWorktree({
      repoCwd: realBase,
      nameHint: 'case-alias',
    });
    assert.equal(path.dirname(created.worktreeCwd), canonicalExpected.replaceAll('\\', '/'));
    assert.equal(recordedWorktreeArgs.length, 1);
    assert.equal(path.dirname(recordedWorktreeArgs[0]![3]!), canonicalExpected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('C7-1 / C7-2：isCodexThreadBusy 兼容 ThreadStatus.type 与顶层/嵌套 activeWriter；collectCodexFinalReport 防空覆写/降级且最新优先', () => {
  // 1. isCodexThreadBusy：覆盖 ThreadStatus 对象与顶层/嵌套 activeWriter
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', status: { type: 'active', activeFlags: [] } } }), true);
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', status: { type: 'idle' } } }), false);
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', status: { type: 'notLoaded' } } }), false);
  assert.equal(isCodexThreadBusy({ activeWriter: 'desktop-client-1', thread: { id: 't1' } }), true);
  assert.equal(isCodexThreadBusy({ activeWriter: { id: 'w1' }, thread: { id: 't1' } }), true);
  assert.equal(isCodexThreadBusy({ activeWriter: null, thread: { id: 't1', activeWriter: false } }), false);
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', activeWriter: true } }), true);
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', activeWriter: 'writer-2' } }), true);
  assert.equal(isCodexThreadBusy({ thread: { id: 't1', activeWriter: '' } }), false);

  // 2. collectCodexFinalReport：拒绝空正文覆写已有非空终稿
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-1', phase: 'final_answer', text: '已确认终稿正文' },
      { id: 'msg-1', phase: 'final_answer', text: '   ' },
    ]),
    '已确认终稿正文',
  );

  // 3. 拒绝将已确认 final_answer / finalAnswer 阶段降级为 null 或 commentary
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-2', phase: 'final_answer', text: '终稿结论 A' },
      { id: 'msg-2', phase: null, text: '' },
    ]),
    '终稿结论 A',
  );
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-3', phase: 'finalAnswer', text: '终稿结论 B' },
      { id: 'msg-3', phase: 'commentary', text: '晚到思考草稿' },
    ]),
    '终稿结论 B',
  );

  // 4. 同阶段非空终稿采用最新快照（更短的合法修订必须覆盖更长的旧终稿，绝非长度优先）
  assert.equal(
    collectCodexFinalReport([
      {
        id: 'msg-4',
        phase: 'final_answer',
        text: '很长的旧版草稿包含已被撤回的旧结论与旧动作块 ```ovsr-action\n{"action":"ask_human"}\n```',
      },
      { id: 'msg-4', phase: 'final_answer', text: '精简后最终结论' },
    ]),
    '精简后最终结论',
  );

  // 5. 避免将旧 commentary 正文与新 final_answer 阶段错误拼接
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-5', phase: 'commentary', text: '内部思考草稿绝不可冒充终稿' },
      { id: 'msg-5', phase: 'final_answer', text: '' },
    ]),
    '',
  );
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-6', phase: 'commentary', text: '内部思考草稿' },
      { id: 'msg-6', phase: 'final_answer', text: '正式终稿' },
    ]),
    '正式终稿',
  );

  // 6. 无 phase 项同样拒绝空覆写且取最新非空快照
  assert.equal(
    collectCodexFinalReport([
      { id: 'msg-7', phase: null, text: '较长旧无阶段正文' },
      { id: 'msg-7', phase: null, text: '较短新正文' },
      { id: 'msg-7', phase: null, text: '' },
    ]),
    '较短新正文',
  );
});

test('C7-1 回归：顶层 activeWriter 与 onBound/assertCurrent 异步窗口外部活动时零次调用 thread/settings/update', async () => {
  const startInMemoryCodex = async (
    threadId: string,
    resumeResult: Record<string, unknown>,
    makeHooks?: (push: (o: Record<string, unknown>) => void) => DriverStartContextPort['hooks'],
  ) => {
    const methods: string[] = [];
    let pushRef!: (o: Record<string, unknown>) => void;
    const spawnFn = (() => {
      const child = Object.assign(new EventEmitter(), {
        pid: 999_999,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
          return true;
        },
      });
      pushRef = (o) => child.stdout.write(`${JSON.stringify(o)}\n`);
      let buf = '';
      child.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number | string; method?: string };
          if (msg.method) methods.push(msg.method);
          if (msg.method === 'initialize' && msg.id !== undefined) {
            pushRef({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'thread/resume' && msg.id !== undefined) {
            pushRef({ jsonrpc: '2.0', id: msg.id, result: resumeResult });
          }
        }
      });
      child.stdin.on('end', () => {
        if (child.exitCode === null) child.kill();
      });
      return child;
    }) as never;

    const driver = createCodexGptDriver({ resolveExe: () => '/fake/codex', spawnFn });
    const hooks = makeHooks ? makeHooks((o) => pushRef(o)) : undefined;
    const handle = await driver.start({
      runId: `run-${threadId}`,
      instanceId: 'inst-1',
      caseId: 'case-c71',
      segment: 1,
      memberId: 'm1',
      role: 'gpt',
      adapter: 'codex-gpt',
      purpose: 'review',
      access: 'read',
      cwd: process.cwd(),
      brief: 'check busy window',
      ephemeralTriState: 'persistent',
      threadId,
      model: 'gpt-5-codex',
      thoughtLevel: 'high',
      hooks,
    });
    const out = await handle.wait();
    return { out, methods };
  };

  // 1. 顶层 payload.activeWriter 直接在 onBound 前阻断
  let boundCalled = false;
  const topWriter = await startInMemoryCodex(
    'thr-top-writer',
    { activeWriter: 'desktop-top', thread: { id: 'thr-top-writer', model: 'old-m', reasoningEffort: 'low' } },
    () => ({ onBound: () => { boundCalled = true; } }),
  );
  assert.equal(topWriter.out.status, 'blocked');
  assert.equal(topWriter.out.reason, 'busy');
  assert.equal(topWriter.out.preStartBlocked, true);
  assert.equal(boundCalled, false);
  assert.equal(topWriter.methods.includes('thread/settings/update'), false);
  assert.equal(topWriter.methods.includes('turn/start'), false);

  // 2. onBound / assertCurrent 异步窗口锁存外部 turn/started -> 零额外 RPC 复核阻断，零次 thread/settings/update
  for (const stage of ['onBound', 'assertCurrent'] as const) {
    let assertCalls = 0;
    const res = await startInMemoryCodex(
      `thr-win-${stage}`,
      { thread: { id: `thr-win-${stage}`, model: 'old-m', reasoningEffort: 'low' } },
      (push) => ({
        async onBound() {
          if (stage === 'onBound') {
            push({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: `thr-win-${stage}`, turnId: 'ext-1' } });
            await new Promise((r) => setTimeout(r, 15));
          }
        },
        async assertCurrent() {
          assertCalls += 1;
          if (stage === 'assertCurrent' && assertCalls === 2) {
            push({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: `thr-win-${stage}`, turnId: 'ext-2' } });
            await new Promise((r) => setTimeout(r, 15));
          }
        },
      }),
    );
    assert.equal(res.out.status, 'blocked');
    assert.equal(res.out.reason, 'busy');
    assert.equal(res.out.preStartBlocked, true);
    assert.equal(res.methods.includes('thread/settings/update'), false, `${stage} 异步窗口外部活动绝不可调用 thread/settings/update`);
    assert.equal(res.methods.includes('turn/start'), false);
    assert.equal(res.methods.includes('thread/read'), false, '异步窗口复核应零新增 RPC');
  }
});

test('K-02：Codex 严格完成态边界（远端 unknown 禁入写盘）与写 report.md 失败按停稳证据释放/留锁', async () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-k02-codex-'));
  try {
    // 1. extractMatchedCodexTurnReadback：无状态/无终稿或显式 status='unknown' 绝不标为终态
    const noStatusNoText = extractMatchedCodexTurnReadback({
      rawRead: { thread: { id: 't1', turns: [{ id: 'turn-1' }] } },
      expectedThreadId: 't1',
      targetTurnId: 'turn-1',
    });
    assert.ok(noStatusNoText);
    assert.equal(noStatusNoText.status, 'unknown');
    assert.equal(noStatusNoText.isTerminal, false);

    const explicitUnknown = extractMatchedCodexTurnReadback({
      rawRead: {
        thread: {
          id: 't1',
          turns: [
            {
              id: 'turn-1',
              status: 'unknown',
              items: [{ id: 'f1', type: 'agentMessage', phase: 'final_answer', text: '不能放行' }],
            },
          ],
        },
      },
      expectedThreadId: 't1',
      targetTurnId: 'turn-1',
    });
    assert.ok(explicitUnknown);
    assert.equal(explicitUnknown.status, 'unknown');
    assert.equal(explicitUnknown.isTerminal, false);

    const normalizedCompleted = extractMatchedCodexTurnReadback({
      rawRead: { thread: { id: 't1', turns: [{ id: 'turn-1', status: ' Completed ' }] } },
      expectedThreadId: 't1',
      targetTurnId: 'turn-1',
    });
    assert.ok(normalizedCompleted);
    assert.equal(normalizedCompleted.status, 'completed');
    assert.equal(normalizedCompleted.isTerminal, true);

    // 2. resolveCodexNonCompletedOutcome 与 settleCodexTurnAfterLoop：远端 unknown 即使此前已有非空 agentItems 也绝不滑入写盘
    const nonCompUnknown = resolveCodexNonCompletedOutcome({
      turnTerminalStatus: 'unknown',
      turnTerminalError: null,
      interactionLoopBroken: false,
      consecutiveInteractionDenials: 0,
      maxInteractionDenials: 8,
      bindingPatch: { threadId: 't1', turnId: 'turn-1' },
    });
    assert.ok(nonCompUnknown);
    assert.equal(nonCompUnknown.outcome.status, 'unknown');
    assert.equal(nonCompUnknown.outcome.reason, 'turn_status_unknown');

    const settledUnknown = await settleCodexTurnAfterLoop({
      runId: 'run-unknown-no-write',
      runsDir,
      effectiveEphemeral: false,
      threadId: 't1',
      turnTerminalStatus: 'unknown',
      turnTerminalError: null,
      interactionLoopBroken: false,
      consecutiveInteractionDenials: 0,
      maxInteractionDenials: 8,
      agentItems: [{ id: 'a1', phase: 'final_answer', text: '已有流式正文也绝不可写盘' }],
      turnFallbackOutputText: 'fallback',
      bindingPatch: { threadId: 't1', turnId: 'turn-1' },
    });
    assert.equal(settledUnknown.outcome.status, 'unknown');
    assert.equal(fs.existsSync(path.join(runsDir, 'run-unknown-no-write', 'report.md')), false);

    // 3. 确认远端 completed + 本地写 report.md 失败 + 双进程停稳 -> failed/artifact_write_failed
    const writeFailRunDir = path.join(runsDir, 'run-write-fail-settled');
    fs.mkdirSync(path.join(writeFailRunDir, 'report.md'), { recursive: true });
    const baseWriteFail = buildCodexCompletedOutcome({
      runId: 'run-write-fail-settled',
      runsDir,
      reportText: '远端已完成正文',
      effectiveEphemeral: false,
      threadId: 't1',
      bindingPatch: { threadId: 't1', turnId: 'turn-1' },
    });
    assert.equal(baseWriteFail.status, 'failed');
    assert.equal(baseWriteFail.reason, 'artifact_write_failed');
    assert.equal(baseWriteFail.result?.['originalStatus'], 'completed');
    assert.equal(baseWriteFail.result?.['originalReason'], 'completed');
    assert.equal('artifactWriteFailed' in (baseWriteFail.result ?? {}), false);

    const settledEv = {
      protocolStop: null,
      forced: false,
      killExit: null,
      exitSeen: true,
      closeSeen: true,
      residualRisk: null,
    } as const;
    const finalizedSettled = finalizeCodexSessionOutcome({
      baseOutcome: baseWriteFail,
      mainEvidence: settledEv,
      readbackStopEvidence: settledEv,
      warnings: [],
    });
    assert.equal(finalizedSettled.status, 'failed');
    assert.equal(finalizedSettled.reason, 'artifact_write_failed');
    assert.equal(finalizedSettled.result?.['originalStatus'], 'completed');
    assert.equal(finalizedSettled.result?.['originalReason'], 'completed');

    // 4. 确认远端 completed + 本地写 report.md 失败 + 任一进程未停稳 -> 仍按 residualRisk 降级 unknown
    const unsettledMain = {
      protocolStop: false,
      forced: true,
      killExit: 0,
      exitSeen: true,
      closeSeen: true,
      residualRisk: 'descendants_unverified' as const,
    };
    const finalizedUnsettledMain = finalizeCodexSessionOutcome({
      baseOutcome: baseWriteFail,
      mainEvidence: unsettledMain,
      readbackStopEvidence: settledEv,
      warnings: [],
    });
    assert.equal(finalizedUnsettledMain.status, 'unknown');
    assert.equal(finalizedUnsettledMain.reason, 'descendants_unverified');
    assert.equal(finalizedUnsettledMain.result?.['originalStatus'], 'completed');
    assert.equal(finalizedUnsettledMain.result?.['originalReason'], 'completed');

    const unsettledReadback = {
      protocolStop: false,
      forced: true,
      killExit: 1,
      exitSeen: false,
      closeSeen: false,
      residualRisk: 'kill_failed' as const,
    };
    const finalizedUnsettledReadback = finalizeCodexSessionOutcome({
      baseOutcome: baseWriteFail,
      mainEvidence: settledEv,
      readbackStopEvidence: unsettledReadback,
      warnings: [],
    });
    assert.equal(finalizedUnsettledReadback.status, 'unknown');
    assert.equal(finalizedUnsettledReadback.reason, 'kill_failed');
    assert.equal(finalizedUnsettledReadback.result?.['originalStatus'], 'completed');
    assert.equal(finalizedUnsettledReadback.result?.['originalReason'], 'completed');

    // 5 & 6. 端到端会话回归：共享轻量内存 Codex mock，验证断线补读 unknown 禁写盘 + 确认完成写失败遇未停稳降 unknown
    const makeMockCodexSpawn = (
      allowExit: boolean,
      onMsg: (
        msg: { id?: number | string; method?: string },
        ctx: { readonly idx: number; readonly push: (o: Record<string, unknown>) => void; readonly stopNow: () => void },
      ) => void,
    ) => {
      let spawnCount = 0;
      return (() => {
        spawnCount += 1;
        const idx = spawnCount;
        const child = Object.assign(new EventEmitter(), {
          pid: undefined as number | undefined,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: () => {
            if (!allowExit) return false;
            if (child.exitCode === null) {
              child.exitCode = 0;
              child.emit('exit', 0, null);
              child.emit('close', 0, null);
            }
            return true;
          },
        });
        const push = (o: Record<string, unknown>) => child.stdout.write(`${JSON.stringify(o)}\n`);
        const stopNow = () => {
          child.stdout.end();
          child.kill();
        };
        let buf = '';
        child.stdin.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            const msg = JSON.parse(line) as { id?: number | string; method?: string };
            if (msg.method === 'initialize' && msg.id !== undefined) push({ jsonrpc: '2.0', id: msg.id, result: {} });
            else if (msg.method === 'project/list' && msg.id !== undefined) push({ jsonrpc: '2.0', id: msg.id, result: { projects: [] } });
            else if (msg.method === 'thread/name/set' && msg.id !== undefined) push({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
            else onMsg(msg, { idx, push, stopNow });
          }
        });
        if (allowExit) child.stdin.on('end', () => child.kill());
        return child;
      }) as never;
    };

    const baseRunCtx = (runId: string, extra?: Partial<DriverStartContextPort>): DriverStartContextPort => ({
      runId,
      instanceId: 'inst-1',
      caseId: 'case-k02',
      segment: 1,
      memberId: 'm1',
      role: 'gpt',
      adapter: 'codex-gpt',
      purpose: 'review',
      access: 'read',
      cwd: process.cwd(),
      runsDir,
      brief: 'k02 check',
      ephemeralTriState: 'persistent',
      ...extra,
    });

    // 5. 断线前已有非空 final_answer，补读返回无状态/无终稿（unknown）-> 绝不滑入写盘，保持 unknown
    {
      const driver = createCodexGptDriver({
        resolveExe: () => '/fake/codex',
        spawnFn: makeMockCodexSpawn(true, (msg, { idx, push, stopNow }) => {
          if (msg.method === 'thread/start' && msg.id !== undefined) {
            push({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-disc-unk', ephemeral: false } } });
          } else if (msg.method === 'thread/read' && msg.id !== undefined) {
            push({
              jsonrpc: '2.0',
              id: msg.id,
              result: { thread: { id: 'thr-disc-unk', turns: idx === 1 ? [] : [{ id: 'turn-disc-unk' }] } },
            });
          } else if (msg.method === 'turn/start' && msg.id !== undefined) {
            push({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-disc-unk' } } });
            push({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: 'thr-disc-unk',
                turnId: 'turn-disc-unk',
                item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '流式草稿绝不可误算完成' },
              },
            });
            stopNow();
          }
        }),
      });
      const out = await (await driver.start(baseRunCtx('run-disc-unknown'))).wait();
      assert.equal(out.status, 'unknown');
      assert.equal(out.reason, 'connection_lost');
      assert.equal(fs.existsSync(path.join(runsDir, 'run-disc-unknown', 'report.md')), false);
    }

    // 6. 远端确认 completed + 本地写 report.md 失败 + 进程未停稳 -> 仍降级 unknown
    {
      fs.mkdirSync(path.join(runsDir, 'run-wf-unsettled', 'report.md'), { recursive: true });
      const driver = createCodexGptDriver({
        resolveExe: () => '/fake/codex',
        stopBudgetMs: 120,
        spawnFn: makeMockCodexSpawn(false, (msg, { push }) => {
          if (msg.method === 'thread/start' && msg.id !== undefined) {
            push({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-wf-u', ephemeral: true } } });
          } else if (msg.method === 'thread/read' && msg.id !== undefined) {
            push({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-wf-u', turns: [] } } });
          } else if (msg.method === 'turn/start' && msg.id !== undefined) {
            push({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-wf-u' } } });
            push({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: {
                threadId: 'thr-wf-u',
                turnId: 'turn-wf-u',
                turn: { id: 'turn-wf-u', status: 'completed', outputText: '远端已完成正文' },
              },
            });
          }
        }),
      });
      const out = await (
        await driver.start(baseRunCtx('run-wf-unsettled', { ephemeral: true, ephemeralTriState: 'ephemeral' }))
      ).wait();
      assert.equal(out.status, 'unknown');
      assert.equal(out.result?.['originalStatus'], 'completed');
      assert.equal(out.result?.['originalReason'], 'completed');
    }
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});
