// tests/unit/drivers/debt-audit-regressions.test.ts — 8.3/规范路径、驱动探测超时分类、Wire 尾步、归档路径边界与有界读取回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgyWireUsageTracker,
  computePersistentGeminiDir,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
  createWorktreeManager,
  prepareCaseContext,
  resolveSourceRunContext,
} from '@ovsr/drivers';
import { buildCodexCompletedOutcome } from '../../../packages/drivers/src/codex-gpt-connection.ts';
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

test('buildCodexCompletedOutcome 严格拦截非法 runId 与路径穿越，不越界写 report.md', () => {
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
      assert.equal(outcome.status, 'unknown', `badId=${JSON.stringify(badId)} 必须被拒绝`);
      assert.equal(outcome.reason, 'report_write_failed');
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
