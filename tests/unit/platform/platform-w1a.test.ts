// tests/unit/platform/platform-w1a.test.ts — Wave 1A 平台原语单测（路径/Git探测/环境清洗/8s停稳/.done信号/IPC重连边界）

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import {
  IpcClient,
  WORKER_ROLE_ENV_KEY,
  assertValidSignalId,
  buildWorkerEnv,
  computeProcessTreeBudget,
  createProcessTreeController,
  createRuntimeLayout,
  foldPathKey,
  hasWorkerRoleEnv,
  isStopEvidenceSettled,
  isWithinRootWin,
  normalizeWinPath,
  probeWorkspace,
  pruneDoneSignals,
  readDoneSignal,
  writeDoneSignal,
  type ProcessLike,
} from '@ovsr/platform';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class FakeChildProcess extends EventEmitter implements ProcessLike {
  pid?: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pipesDestroyed = 0;
  readonly stdin = {
    destroy: () => {
      this.pipesDestroyed += 1;
    },
  };
  readonly stdout = {
    destroy: () => {
      this.pipesDestroyed += 1;
    },
  };
  readonly stderr = {
    destroy: () => {
      this.pipesDestroyed += 1;
    },
  };

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  emitClose(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.emit('close', code, signal);
  }
}

test('Windows 路径规范化词法折叠、isWithinRootWin 与 probeWorkspace 三态探测', async () => {
  assert.equal(normalizeWinPath('\\\\?\\c:\\Repo\\Sub\\..\\Dir\\'), 'C:/Repo/Dir');
  assert.equal(normalizeWinPath('\\\\?\\UNC\\srv\\share\\dir\\'), '//srv/share/dir');
  assert.equal(normalizeWinPath('d:\\'), 'D:/');
  assert.equal(foldPathKey('C:\\Repo\\Sub\\', 'win32'), 'c:/repo/sub');

  assert.equal(isWithinRootWin('c:/repo/sub/file.ts', 'C:\\REPO\\'), true);
  assert.equal(isWithinRootWin('C:\\Repo2\\file.ts', 'C:\\Repo'), false);
  assert.equal(isWithinRootWin('C:/a', 'C:/'), true);

  const gitRes = await probeWorkspace('C:\\Repo\\packages\\core', {
    platform: 'win32',
    realpath: (p) => p,
    execGit: async () => ({
      ok: true,
      stdout: 'C:\\Repo\nC:\\Repo\\.git\n',
      stderr: '',
      exitCode: 0,
    }),
  });
  assert.equal(gitRes.gitState, 'git');
  assert.equal(gitRes.checkoutKey, 'git:c:/repo');
  assert.equal(gitRes.repoKey, 'git:c:/repo/.git');
  assert.equal(gitRes.cwdRel, 'packages/core');

  const nonGitRes = await probeWorkspace('C:\\PlainDir', {
    platform: 'win32',
    realpath: (p) => p,
    execGit: async () => ({
      ok: false,
      stdout: '',
      stderr: 'fatal: not a git repository (or any of the parent directories): .git',
      exitCode: 128,
    }),
  });
  assert.equal(nonGitRes.gitState, 'non_git');
  assert.equal(nonGitRes.checkoutKey, 'dir:c:/plaindir');
  assert.equal(nonGitRes.gitProbeAnchor, undefined);

  const unknownRes = await probeWorkspace('C:\\Repo\\Sub', {
    platform: 'win32',
    realpath: (p) => p,
    execGit: async () => ({
      ok: false,
      stdout: '',
      stderr: 'git timeout',
      exitCode: null,
      errorCode: 'ETIMEDOUT',
    }),
  });
  assert.equal(unknownRes.gitState, 'unknown');
  assert.equal(unknownRes.checkoutKey, 'dir:c:/repo/sub');
  assert.equal(unknownRes.gitProbeAnchor, 'c:/repo/sub');
});

test('buildWorkerEnv 黑名单大小写不敏感清洗与 hasWorkerRoleEnv 递归守门', () => {
  const clean = buildWorkerEnv(
    {
      PATH: 'C:\\Windows\\System32',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
      antigravity_host_id: 'secret-host',
      PLUGIN_DATA: 'C:\\active\\data',
      plugin_secret: 'nope',
      agy_overseer_worker_role: 'old-role',
      NON_STRING: 12345,
      UNDEF_VAL: undefined,
    },
    'implementer',
  );

  assert.equal(clean['PATH'], 'C:\\Windows\\System32');
  assert.equal(clean['HTTPS_PROXY'], 'http://127.0.0.1:7890');
  assert.equal(clean['NODE_EXTRA_CA_CERTS'], 'C:\\certs\\corp.pem');
  assert.equal(clean[WORKER_ROLE_ENV_KEY], 'implementer');
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in clean, false);
  assert.equal('antigravity_host_id' in clean, false);
  assert.equal('PLUGIN_DATA' in clean, false);
  assert.equal('plugin_secret' in clean, false);
  assert.equal('agy_overseer_worker_role' in clean, false);
  assert.equal('NON_STRING' in clean, false);

  assert.equal(hasWorkerRoleEnv({}), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '   \t\n ' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: 123 }), false);
  assert.equal(hasWorkerRoleEnv({ agy_overseer_worker_role: 'reviewer' }), true);
});

test('8s 四阶段 process-tree：预算缩放、共享 Promise、endTurnReceived 锁存、强杀风险与主动毁管', async () => {
  assert.deepEqual(computeProcessTreeBudget(8000, false), {
    totalMs: 8000,
    gracefulMs: 4000,
    killMs: 3000,
    drainMs: 1000,
  });
  assert.deepEqual(computeProcessTreeBudget(100, false), {
    totalMs: 100,
    gracefulMs: 50,
    killMs: 37,
    drainMs: 13,
  });
  assert.deepEqual(computeProcessTreeBudget(8000, true), {
    totalMs: 8000,
    gracefulMs: 0,
    killMs: 3000,
    drainMs: 1000,
  });

  // 1. 优雅退出 + 单次共享 Promise 锁存首次 cause
  const child1 = new FakeChildProcess(1001);
  let taskkillCalls = 0;
  const ctrl1 = createProcessTreeController({
    child: child1,
    budgetMs: 200,
    platform: 'win32',
    sendProtocolCancel: async () => {
      setTimeout(() => {
        child1.emitExit(0);
        child1.emitClose(0);
      }, 10);
      return true;
    },
    execTaskkill: async () => {
      taskkillCalls += 1;
      return { exitCode: 0, timedOut: false };
    },
  });
  const p1 = ctrl1.stop('first_cause');
  const p2 = ctrl1.stop('second_cause');
  assert.equal(p1, p2);
  const res1 = await p1;
  assert.equal(res1.cause, 'first_cause');
  assert.equal(taskkillCalls, 0);
  assert.deepEqual(res1.evidence, {
    protocolStop: true,
    forced: false,
    killExit: null,
    exitSeen: true,
    closeSeen: true,
    residualRisk: null,
  });
  assert.equal(isStopEvidenceSettled(res1.evidence), true);

  // 2. 已退出进程绝不按 PID 追杀
  const childExited = new FakeChildProcess(1002);
  childExited.exitCode = 0;
  let exitedKillCalled = false;
  const ctrlExited = createProcessTreeController({
    child: childExited,
    budgetMs: 80,
    platform: 'win32',
    execTaskkill: async () => {
      exitedKillCalled = true;
      return { exitCode: 0, timedOut: false };
    },
  });
  setTimeout(() => childExited.emitClose(0), 5);
  const resExited = await ctrlExited.stop('already_gone');
  assert.equal(exitedKillCalled, false);
  assert.equal(resExited.evidence.forced, false);
  assert.equal(resExited.evidence.residualRisk, null);

  // 3. Windows taskkill 退出 0/128 均标 descendants_unverified；主动毁管触发的 close 不计自然闭合
  const childPipeOpen = new FakeChildProcess(1003);
  const ctrlPipeOpen = createProcessTreeController({
    child: childPipeOpen,
    budgetMs: 80,
    skipGracefulWait: true,
    platform: 'win32',
    execTaskkill: async () => {
      childPipeOpen.emitExit(1);
      // 模拟主动销毁管道后才触发 close（绝不计入自然 closeSeen）
      const origDestroy = childPipeOpen.stdout.destroy;
      childPipeOpen.stdout.destroy = () => {
        origDestroy();
        childPipeOpen.emitClose(1);
      };
      return { exitCode: 128, timedOut: false };
    },
  });
  const resPipe = await ctrlPipeOpen.stop('force_stop');
  assert.equal(resPipe.evidence.forced, true);
  assert.equal(resPipe.evidence.killExit, 128);
  assert.equal(resPipe.evidence.exitSeen, true);
  assert.equal(resPipe.evidence.closeSeen, false, '主动销毁管道触发的 close 绝不计入自然闭合');
  assert.equal(resPipe.evidence.residualRisk, 'pipe_open_after_exit');
  assert.equal(isStopEvidenceSettled(resPipe.evidence), false);

  // 4. Windows taskkill 退出 0 且自然 close -> 仍标 descendants_unverified
  const childKill0 = new FakeChildProcess(1004);
  const ctrlKill0 = createProcessTreeController({
    child: childKill0,
    budgetMs: 80,
    skipGracefulWait: true,
    platform: 'win32',
    execTaskkill: async () => {
      childKill0.emitExit(1);
      childKill0.emitClose(1);
      return { exitCode: 0, timedOut: false };
    },
  });
  const resKill0 = await ctrlKill0.stop('kill_0');
  assert.equal(resKill0.evidence.killExit, 0);
  assert.equal(resKill0.evidence.residualRisk, 'descendants_unverified');

  // 5. endTurnReceived 同步锁存后绝不再发 cancel
  const childLatched = new FakeChildProcess(1005);
  let cancelCalled = false;
  const ctrlLatched = createProcessTreeController({
    child: childLatched,
    budgetMs: 120,
    platform: 'win32',
    sendProtocolCancel: async () => {
      cancelCalled = true;
      return true;
    },
  });
  ctrlLatched.markEndTurnReceived();
  assert.equal(ctrlLatched.endTurnReceived, true);
  setTimeout(() => {
    childLatched.emitExit(0);
    childLatched.emitClose(0);
  }, 10);
  const resLatched = await ctrlLatched.stop('late_stop');
  assert.equal(cancelCalled, false);
  assert.equal(resLatched.endTurnReceived, true);
  assert.equal(resLatched.evidence.protocolStop, null);
  assert.equal(resLatched.evidence.residualRisk, null);

  // 6. POSIX 进程组 -pid 先 SIGTERM 宽限后再 SIGKILL
  const childPosix = new FakeChildProcess(2001);
  const signalsSent: Array<{ pid: number; sig: string }> = [];
  const ctrlPosix = createProcessTreeController({
    child: childPosix,
    budgetMs: 120,
    skipGracefulWait: true,
    posixTermGraceMs: 15,
    platform: 'linux',
    killGroup: (negPid, sig) => {
      signalsSent.push({ pid: negPid, sig });
      if (sig === 'SIGKILL') {
        childPosix.emitExit(null, 'SIGKILL');
        childPosix.emitClose(null, 'SIGKILL');
      }
      return { ok: true };
    },
  });
  const resPosix = await ctrlPosix.stop('posix_stop');
  assert.deepEqual(signalsSent, [
    { pid: -2001, sig: 'SIGTERM' },
    { pid: -2001, sig: 'SIGKILL' },
  ]);
  assert.equal(resPosix.evidence.forced, true);
  assert.equal(resPosix.evidence.exitSeen, true);
  assert.equal(resPosix.evidence.closeSeen, true);

  // 7. 永不返回与滞后 reject 的 sendProtocolCancel 须受阶段 1 预算约束并进入强杀，且零 UnhandledPromiseRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const childHung = new FakeChildProcess(3001);
    let hungKills = 0;
    const t0 = performance.now();
    const ctrlHung = createProcessTreeController({
      child: childHung,
      budgetMs: 80,
      platform: 'win32',
      sendProtocolCancel: () => new Promise<boolean>(() => {}),
      execTaskkill: async () => {
        hungKills += 1;
        childHung.emitExit(1);
        childHung.emitClose(1);
        return { exitCode: 0, timedOut: false };
      },
    });
    const resHung = await ctrlHung.stop('hung_cancel');
    assert.equal(resHung.evidence.protocolStop, false);
    assert.equal(resHung.evidence.forced, true);
    assert.equal(hungKills, 1);
    assert.ok(performance.now() - t0 < 1000, '僵死 cancel 应在缩放预算内收敛');

    const childLateRej = new FakeChildProcess(3002);
    const ctrlLateRej = createProcessTreeController({
      child: childLateRej,
      budgetMs: 40,
      platform: 'win32',
      sendProtocolCancel: () =>
        new Promise<boolean>((_resolve, reject) => {
          setTimeout(() => reject(new Error('late cancel boom')), 35);
        }),
      execTaskkill: async () => {
        childLateRej.emitExit(1);
        childLateRej.emitClose(1);
        return { exitCode: 0, timedOut: false };
      },
    });
    const resLateRej = await ctrlLateRej.stop('late_reject');
    assert.equal(resLateRej.evidence.protocolStop, false);
    assert.equal(resLateRej.evidence.forced, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(unhandled.length, 0, '滞后 rejection 必须被吞错，严禁触发 UnhandledPromiseRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // 8. 先注册 exit 监听并在回调内调用 stop()：Windows 与 POSIX 均严禁对已退出 PID 追杀
  for (const plat of ['win32', 'linux'] as const) {
    const childOrder = new FakeChildProcess(plat === 'win32' ? 4001 : 4002);
    let stopPromise: ReturnType<ReturnType<typeof createProcessTreeController>['stop']> | undefined;
    let killCalled = false;
    let ctrlOrder!: ReturnType<typeof createProcessTreeController>;
    childOrder.once('exit', () => {
      stopPromise = ctrlOrder.stop(`exit_listener_${plat}`);
    });
    ctrlOrder = createProcessTreeController({
      child: childOrder,
      budgetMs: 80,
      skipGracefulWait: true,
      platform: plat,
      execTaskkill: async () => {
        killCalled = true;
        return { exitCode: 0, timedOut: false };
      },
      killGroup: () => {
        killCalled = true;
        return { ok: true };
      },
    });
    childOrder.emitExit(0);
    childOrder.emitClose(0);
    assert.ok(stopPromise);
    const resOrder = await stopPromise;
    assert.equal(killCalled, false, `${plat} 已退出进程严禁按 PID 追杀`);
    assert.equal(resOrder.evidence.forced, false);
    assert.equal(resOrder.evidence.exitSeen, true);
    assert.equal(resOrder.evidence.closeSeen, true);
    assert.equal(resOrder.evidence.residualRisk, null);
  }
});

test('.done 信号模块：ID 校验、512B 上限、幂等写入、退避重试、保留清理与 RuntimeLayout.signalsDir', async () => {
  const tmp = makeTempDir('ovsr-signals-');
  try {
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: tmp,
      pluginDataDir: path.join(tmp, 'data'),
      tempDir: path.join(tmp, 'tmp'),
    });
    assert.equal(path.basename(layout.signalsDir), 'agy-overseer-next-signals');

    assert.throws(
      () => assertValidSignalId('../escape'),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    assert.throws(
      () => assertValidSignalId('a..b'),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    const payload = {
      v: 1 as const,
      runId: 'run-1',
      status: 'completed',
      endedAt: '2026-01-01T00:00:00.000Z',
    };

    // 模拟前两次 EBUSY 后成功，校验退避序列 20/50
    const delays: number[] = [];
    let renameCalls = 0;
    const writtenPath = await writeDoneSignal(layout.signalsDir, 'case-1.s1', payload, {
      sleep: async (ms) => {
        delays.push(ms);
      },
      renameFn: (oldP, newP) => {
        renameCalls += 1;
        if (renameCalls <= 2) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        fs.renameSync(oldP, newP);
      },
    });
    assert.deepEqual(delays, [20, 50]);
    assert.ok(fs.existsSync(writtenPath));
    assert.deepEqual(readDoneSignal(layout.signalsDir, 'case-1.s1'), payload);

    // 合法旧文件幂等视作成功，不覆盖
    await writeDoneSignal(layout.signalsDir, 'case-1.s1', {
      ...payload,
      status: 'failed',
    });
    assert.equal(readDoneSignal(layout.signalsDir, 'case-1.s1')?.status, 'completed');

    // 历史旧 .done 含 status='awaiting_human'：读边界归一为 'standby'，不改写磁盘文件，幂等补发后亦保持归一结果
    const legacyDonePath = path.join(layout.signalsDir, 'legacy-case.s1.done');
    const legacyRaw = JSON.stringify({ v: 1, runId: 'legacy-case', status: 'awaiting_human', endedAt: payload.endedAt });
    fs.writeFileSync(legacyDonePath, legacyRaw, 'utf8');
    assert.deepEqual(readDoneSignal(layout.signalsDir, 'legacy-case.s1'), {
      v: 1, runId: 'legacy-case', status: 'standby', endedAt: payload.endedAt,
    });
    assert.equal(fs.readFileSync(legacyDonePath, 'utf8'), legacyRaw, '读归一严禁改写历史磁盘 .done 文件');
    await writeDoneSignal(layout.signalsDir, 'legacy-case.s1', { v: 1, runId: 'legacy-case', status: 'standby', endedAt: payload.endedAt });
    assert.equal(readDoneSignal(layout.signalsDir, 'legacy-case.s1')?.status, 'standby');
    assert.equal(fs.readFileSync(legacyDonePath, 'utf8'), legacyRaw, '幂等返回不得改写合法历史 .done 文件');

    // 超 512 字节文件读拒绝报 TOO_LARGE
    fs.writeFileSync(path.join(layout.signalsDir, 'oversize.done'), 'x'.repeat(600), 'utf8');
    assert.throws(
      () => readDoneSignal(layout.signalsDir, 'oversize'),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.TOO_LARGE,
    );

    // 保留策略清理（按 maxFiles）
    await writeDoneSignal(layout.signalsDir, 'sig-a', payload);
    await writeDoneSignal(layout.signalsDir, 'sig-b', payload);
    const pruned = pruneDoneSignals(layout.signalsDir, { maxFiles: 2, maxAgeMs: 10_000_000 });
    assert.ok(pruned >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('IpcClient 明确未投递单次重连（503 offline / 409 stale）与业务 409 / 畸形 / 写后断线严禁重投', async () => {
  type ServerBehavior =
    | 'offline-503'
    | 'stale-409'
    | 'biz-409'
    | 'malformed'
    | 'bad-major-503'
    | 'bad-major-409'
    | 'missing-id-503'
    | 'missing-id-409'
    | 'cross-profile-503'
    | 'ok';
  let server1Mode: ServerBehavior = 'offline-503';
  let server2Profile: 'next' | 'release' = 'next';
  let server2InstanceId = 'sc-new';
  let server1Hits = 0;
  let server2Hits = 0;

  const server1 = http.createServer((_req, res) => {
    server1Hits += 1;
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (server1Mode === 'offline-503') {
      sendJson(503, {
        ok: false,
        instanceId: 'sc-old',
        profile: 'next',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'draining' },
      });
      return;
    }
    if (server1Mode === 'stale-409') {
      sendJson(409, {
        ok: false,
        instanceId: 'sc-new',
        profile: 'next',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.INSTANCE_MISMATCH, message: 'stale' },
      });
      return;
    }
    if (server1Mode === 'biz-409') {
      sendJson(409, {
        ok: false,
        instanceId: 'sc-old',
        profile: 'next',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.REQUEST_CONFLICT, message: 'conflict' },
      });
      return;
    }
    if (server1Mode === 'bad-major-503') {
      sendJson(503, {
        ok: false,
        instanceId: 'sc-old',
        profile: 'next',
        ipcMajor: 3,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'v3' },
      });
      return;
    }
    if (server1Mode === 'bad-major-409') {
      sendJson(409, {
        ok: false,
        instanceId: 'sc-new',
        profile: 'next',
        ipcMajor: 3,
        error: { code: ERROR_CODES.INSTANCE_MISMATCH, message: 'v3' },
      });
      return;
    }
    if (server1Mode === 'missing-id-503') {
      sendJson(503, {
        ok: false,
        profile: 'next',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'no id' },
      });
      return;
    }
    if (server1Mode === 'missing-id-409') {
      sendJson(409, {
        ok: false,
        error: { code: ERROR_CODES.INSTANCE_MISMATCH, message: 'no major or id' },
      });
      return;
    }
    if (server1Mode === 'cross-profile-503') {
      sendJson(503, {
        ok: false,
        instanceId: 'sc-old',
        profile: 'release',
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'other channel' },
      });
      return;
    }
    if (server1Mode === 'malformed') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('not-json');
      return;
    }
    sendJson(200, { ok: true, instanceId: 'sc-old', profile: 'next', ipcMajor: IPC_MAJOR });
  });

  const server2 = http.createServer((_req, res) => {
    server2Hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        instanceId: server2InstanceId,
        profile: server2Profile,
        ipcMajor: IPC_MAJOR,
        servedBy: 'server2',
      }),
    );
  });

  await new Promise<void>((r) => server1.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => server2.listen(0, '127.0.0.1', () => r()));
  const addr1 = server1.address();
  const addr2 = server2.address();
  assert.ok(addr1 && typeof addr1 !== 'string');
  assert.ok(addr2 && typeof addr2 !== 'string');

  try {
    // 1. 503 SIDECAR_OFFLINE -> not_delivered_offline 重连一次成功
    const reasons1: string[] = [];
    const client1 = new IpcClient({
      port: addr1.port,
      expectedInstanceId: 'sc-old',
      expectedProfile: 'next',
      reconnect: async (reason) => {
        reasons1.push(reason);
        return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
      },
    });
    const r1 = await client1.request<{ servedBy: string }>({
      method: 'POST',
      path: '/dispatch',
      body: { x: 1 },
      isWrite: true,
    });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.body.servedBy, 'server2');
    assert.deepEqual(reasons1, ['not_delivered_offline']);

    // 2. 409 INSTANCE_MISMATCH -> not_delivered_stale 重连一次成功
    server1Mode = 'stale-409';
    const reasons2: string[] = [];
    const client2 = new IpcClient({
      port: addr1.port,
      expectedInstanceId: 'sc-old',
      expectedProfile: 'next',
      reconnect: async (reason) => {
        reasons2.push(reason);
        return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
      },
    });
    const r2 = await client2.request<{ servedBy: string }>({
      method: 'POST',
      path: '/dispatch',
      body: { x: 2 },
      isWrite: true,
    });
    assert.equal(r2.statusCode, 200);
    assert.deepEqual(reasons2, ['not_delivered_stale']);

    // 3. 业务 409（无实例失配证据）严禁自动重连重投
    server1Mode = 'biz-409';
    const reasons3: string[] = [];
    const hitsBeforeBiz = server2Hits;
    const client3 = new IpcClient({
      port: addr1.port,
      expectedInstanceId: 'sc-old',
      expectedProfile: 'next',
      reconnect: async (reason) => {
        reasons3.push(reason);
        return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
      },
    });
    const r3 = await client3.request({ method: 'POST', path: '/dispatch', body: {}, isWrite: true });
    assert.equal(r3.statusCode, 409);
    assert.equal(reasons3.length, 0);
    assert.equal(server2Hits, hitsBeforeBiz);

    // 4. 畸形 503 响应严禁自动重连重投
    server1Mode = 'malformed';
    const reasons4: string[] = [];
    const client4 = new IpcClient({
      port: addr1.port,
      expectedInstanceId: 'sc-old',
      expectedProfile: 'next',
      reconnect: async (reason) => {
        reasons4.push(reason);
        return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
      },
    });
    await assert.rejects(
      () => client4.request({ method: 'POST', path: '/dispatch', body: {}, isWrite: true }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
    );
    assert.equal(reasons4.length, 0);

    // 5. ipcMajor: 3 或缺协议/身份字段的 503/409 写请求 Fail-Closed 抛 SIDECAR_PROTOCOL 且严禁重投
    for (const badMode of ['bad-major-503', 'bad-major-409', 'missing-id-503', 'missing-id-409'] as const) {
      server1Mode = badMode;
      const hitsBefore = server2Hits;
      let reconnectCalled = false;
      const badClient = new IpcClient({
        port: addr1.port,
        expectedInstanceId: 'sc-old',
        expectedProfile: 'next',
        reconnect: async () => {
          reconnectCalled = true;
          return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
        },
      });
      await assert.rejects(
        () => badClient.request({ method: 'POST', path: '/dispatch', body: {}, isWrite: true }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.SIDECAR_PROTOCOL &&
          err.retryable === false,
      );
      assert.equal(reconnectCalled, false, `${badMode} 严禁重连`);
      assert.equal(server2Hits, hitsBefore, `${badMode} 严禁重投`);
    }

    // 6. 跨 profile 的 503 SIDECAR_OFFLINE 不得误判为同通道 offline 重连
    server1Mode = 'cross-profile-503';
    let crossReconnectCalled = false;
    const crossClient = new IpcClient({
      port: addr1.port,
      expectedInstanceId: 'sc-old',
      expectedProfile: 'next',
      reconnect: async () => {
        crossReconnectCalled = true;
        return { port: addr2.port, expectedInstanceId: 'sc-new', expectedProfile: 'next' };
      },
    });
    await assert.rejects(
      () => crossClient.request({ method: 'POST', path: '/dispatch', body: {}, isWrite: true }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );
    assert.equal(crossReconnectCalled, false);

    // 7. 重连继承请求级 expectedInstanceId/expectedProfile：请求级 A/next，重连仅返 { port }，二次遇 B/release 必须拒收
    server1Mode = 'offline-503';
    server2InstanceId = 'B';
    server2Profile = 'release';
    const reqScopedClient = new IpcClient({
      port: addr1.port,
      reconnect: async () => ({ port: addr2.port }),
    });
    await assert.rejects(
      () =>
        reqScopedClient.request({
          method: 'POST',
          path: '/dispatch',
          body: { req: 'scoped' },
          isWrite: true,
          expectedInstanceId: 'A',
          expectedProfile: 'next',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    // 即使重连显式刷新 expectedInstanceId='B'，仍须保持原 expectedProfile='next' 隔离，遇 B/release 必须拒收
    const reqProfileKeepClient = new IpcClient({
      port: addr1.port,
      reconnect: async () => ({ port: addr2.port, expectedInstanceId: 'B' }),
    });
    await assert.rejects(
      () =>
        reqProfileKeepClient.request({
          method: 'POST',
          path: '/dispatch',
          body: { req: 'profile-keep' },
          isWrite: true,
          expectedInstanceId: 'A',
          expectedProfile: 'next',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );
    assert.ok(server1Hits >= 10);
  } finally {
    await new Promise<void>((r) => server1.close(() => r()));
    await new Promise<void>((r) => server2.close(() => r()));
  }
});
