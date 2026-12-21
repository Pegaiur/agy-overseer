// 平台层 process-tree 纯逻辑与假进程状态机单测（零真实 child_process）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CLEANUP_BUDGET_MS,
  DEFAULT_FORCE_KILL_BUDGET_MS,
  DEFAULT_GRACEFUL_BUDGET_MS,
  DEFAULT_STOP_BUDGET_MS,
  createStopBudget,
  spawnManagedProcess,
  terminateProcessTree,
} from '../../../src/platform/process-tree.mjs';
import { createFakeChildProcess } from '../../support/fakes/acp-proc.mjs';

test('1. 四阶段 8s 单调预算切分（4s 优雅 + 3s 强杀 + 1s 收尾）与小预算等比缩放不越界', () => {
  assert.equal(DEFAULT_STOP_BUDGET_MS, 8_000);
  assert.equal(DEFAULT_GRACEFUL_BUDGET_MS, 4_000);
  assert.equal(DEFAULT_FORCE_KILL_BUDGET_MS, 3_000);
  assert.equal(DEFAULT_CLEANUP_BUDGET_MS, 1_000);

  let mono = 100;
  const b8 = createStopBudget({ nowFn: () => mono });
  assert.equal(b8.gracefulRemainingMs(), 4_000);
  assert.equal(b8.forceKillRemainingMs(), 3_000);
  assert.equal(b8.cleanupRemainingMs(), 1_000);

  mono = 4_100;
  assert.equal(b8.gracefulRemainingMs(), 0);
  assert.equal(b8.forceKillRemainingMs(), 3_000);
  assert.equal(b8.cleanupRemainingMs(), 1_000);

  mono = 7_100;
  assert.equal(b8.gracefulRemainingMs(), 0);
  assert.equal(b8.forceKillRemainingMs(), 0);
  assert.equal(b8.cleanupRemainingMs(), 1_000);

  const scaled = createStopBudget({ totalBudgetMs: 400, nowFn: () => 0 });
  assert.equal(scaled.gracefulBudgetMs + scaled.forceKillBudgetMs + scaled.cleanupBudgetMs, 400);
  assert.equal(scaled.gracefulBudgetMs, 200);
  assert.equal(scaled.forceKillBudgetMs, 150);
  assert.equal(scaled.cleanupBudgetMs, 50);
});

test('2. 重复 stop 幂等、启动同步失败与 spawn 前取消诚实返回 null 证据', async () => {
  const failed = spawnManagedProcess({
    exe: 'missing.exe',
    spawnFn: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(failed.hasSpawned(), false);
  const [e1, e2] = await Promise.all([failed.stop({ cause: 'cancelled' }), failed.stop({ cause: 'disposed' })]);
  assert.deepEqual(e1, e2);
  assert.deepEqual(e1, {
    protocolStop: null,
    forced: null,
    killExit: null,
    exitSeen: null,
    closeSeen: null,
    residualRisk: null,
  });

  let taskkillCalls = 0;
  const fakeChild = createFakeChildProcess({ pid: 9001, autoCloseOnExit: true });
  const proc = spawnManagedProcess({
    exe: 'fake.exe',
    platform: 'win32',
    spawnFn: () => fakeChild,
    execFileFn: (_file, _args, _opts, cb) => {
      taskkillCalls += 1;
      fakeChild.emitExit(1, null);
      cb(null, '', '');
      return {};
    },
  });
  const s1 = proc.stop({ cause: 'cancelled', totalBudgetMs: 120, gracefulBudgetMs: 30, forceKillBudgetMs: 60, cleanupBudgetMs: 30 });
  const s2 = proc.stop({ cause: 'duplicate', totalBudgetMs: 120, gracefulBudgetMs: 30, forceKillBudgetMs: 60, cleanupBudgetMs: 30 });
  const [ev1, ev2] = await Promise.all([s1, s2]);
  assert.equal(s1, s2);
  assert.deepEqual(ev1, ev2);
  assert.equal(taskkillCalls, 1);
  assert.equal(ev1.forced, true);
  assert.equal(ev1.killExit, 0);
  assert.equal(ev1.exitSeen, true);
  assert.equal(ev1.closeSeen, true);
  assert.equal(ev1.residualRisk, 'descendants_unverified');
});

test('3. taskkill 退出码 0 / 128 / 超时与根先退子未退（不按 PID 追杀）', async () => {
  // 3a) exitCode 128：目标在 taskkill 抵达前已退
  const c128 = createFakeChildProcess({ pid: 1280, autoCloseOnExit: true });
  const r128 = await terminateProcessTree(c128, {
    platform: 'win32',
    timeoutMs: 200,
    execFileFn: (file, args, opts, cb) => {
      assert.equal(file, 'taskkill.exe');
      assert.deepEqual(args, ['/PID', '1280', '/T', '/F']);
      assert.equal(opts.windowsHide, true);
      const err = new Error('process not found');
      err.code = 128;
      cb(err);
      return {};
    },
  });
  assert.equal(r128.forced, true);
  assert.equal(r128.killExit, 128);
  assert.equal(r128.notFound, true);

  // 3b) taskkill 超时：诚实标 killExit='ETIMEDOUT'、residualRisk='kill_timeout' 并触发 child.kill 兜底
  const cTo = createFakeChildProcess({ pid: 1281, autoCloseOnExit: false });
  const rTo = await terminateProcessTree(cTo, {
    platform: 'win32',
    timeoutMs: 40,
    execFileFn: () => ({ kill() {} }),
  });
  assert.equal(rTo.forced, true);
  assert.equal(rTo.killExit, 'ETIMEDOUT');
  assert.equal(rTo.timedOut, true);
  assert.equal(rTo.residualRisk, 'kill_timeout');
  assert.equal(cTo.killCalls.length, 1);

  // 3c) 根先退子未退（管道滞留）：绝不再按 PID 调 taskkill，且强毁流不伪造 closeSeen=true
  let taskkillAfterExit = 0;
  const cPipe = createFakeChildProcess({ pid: 1282, autoCloseOnExit: false });
  const procPipe = spawnManagedProcess({
    exe: 'fake.exe',
    platform: 'win32',
    spawnFn: () => cPipe,
    execFileFn: () => {
      taskkillAfterExit += 1;
      return {};
    },
  });
  cPipe.emitExit(0, null);
  const pipeEv = await procPipe.stop({
    cause: 'cancelled',
    totalBudgetMs: 120,
    gracefulBudgetMs: 40,
    forceKillBudgetMs: 40,
    cleanupBudgetMs: 40,
  });
  assert.equal(taskkillAfterExit, 0, '原进程已退出后不得再按 PID 调用 taskkill');
  assert.equal(pipeEv.forced, false);
  assert.equal(pipeEv.exitSeen, true);
  assert.equal(pipeEv.closeSeen, false, '超时主动销毁管道不得计为自然闭合');
  assert.equal(pipeEv.residualRisk, 'pipe_open_after_exit');
});

test('4. POSIX 进程组停稳（detached:true + -pgid SIGTERM → 宽限 → SIGKILL）', async () => {
  const signals = [];
  let spawnOpts = null;
  const fakePosix = createFakeChildProcess({ pid: 5566, autoCloseOnExit: false });
  const proc = spawnManagedProcess({
    exe: '/usr/bin/fake',
    platform: 'linux',
    posixGraceMs: 40,
    spawnFn: (_exe, _args, opts) => {
      spawnOpts = opts;
      return fakePosix;
    },
    killFn: (targetPid, sig) => {
      signals.push({ targetPid, sig });
      if (sig === 'SIGKILL') fakePosix.emitExit(null, 'SIGKILL');
    },
  });
  assert.equal(spawnOpts.detached, true);
  const ev = await proc.stop({
    cause: 'cancelled',
    totalBudgetMs: 220,
    gracefulBudgetMs: 40,
    forceKillBudgetMs: 140,
    cleanupBudgetMs: 40,
  });
  assert.deepEqual(signals, [
    { targetPid: -5566, sig: 'SIGTERM' },
    { targetPid: -5566, sig: 'SIGKILL' },
  ]);
  assert.equal(ev.forced, true);
  assert.equal(ev.killExit, 'SIGKILL');
  assert.equal(ev.exitSeen, true);
  assert.equal(ev.closeSeen, false);
  assert.equal(ev.residualRisk, 'pipe_open_after_exit');
});

test('5. P1-5 回归：skipGracefulWait=true 强制将 gracefulBudgetMs 置 0，保留完整强杀预算', async () => {
  let observedKillTimeout = null;
  const childBudget = createFakeChildProcess({ pid: 9595, autoCloseOnExit: true });
  const managedBudget = spawnManagedProcess({
    exe: 'C:\\fake\\agy.exe',
    args: [],
    platform: 'win32',
    spawnFn: () => childBudget,
    execFileFn: (_file, _args, opts, cb) => {
      observedKillTimeout = opts.timeout;
      childBudget.emitExit(1, null);
      cb(null, '', '');
    },
  });
  await managedBudget.stop({
    cause: 'cancelled',
    totalBudgetMs: 4000,
    gracefulBudgetMs: 4000,
    forceKillBudgetMs: 3000,
    cleanupBudgetMs: 1000,
    skipGracefulWait: true,
  });
  assert.ok(
    observedKillTimeout >= 2800 && observedKillTimeout <= 3000,
    `skipGracefulWait 应保留完整强杀预算，实测 ${observedKillTimeout}`,
  );
});
