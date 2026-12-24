// tests/integration/debt-audit-r1-store-ipc-git.test.ts — R1 盲审 P1#4/P2#6/P2#7 结算绑定冲突、重载路由与 Git 进程树强停端到端回归

import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverPort,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { IpcClient, createSignalsStore } from '@ovsr/platform';
import { execGitManaged } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';
import { createSidecarHttpServer } from '../../packages/sidecar/src/http-server.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(dir: string) {
  return {
    cwd: dir,
    checkoutRoot: dir,
    checkoutKey: `dir:${dir.toLowerCase()}`,
    repoKey: `dir:${dir.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const CLEAN_STOP_EVIDENCE: StopEvidence = {
  protocolStop: false,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

function makeFakeDrivers(
  startFn: (ctx: DriverStartContextPort) => Promise<DriverRunHandlePort> | DriverRunHandlePort,
): DriverRegistryPort {
  const adapter: DriverPort = {
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    async start(ctx) {
      return await startFn(ctx);
    },
  };
  return {
    hasAdapter: () => true,
    getAdapter: () => adapter,
    disposeAll: async () => {},
  };
}

test('R1-P1#4：binding-sync unknown 结算冲突回滚报 BUSY/session_busy、preStartBlocked 保留证据且零 sessionKey、活跃 ephemeral 不阻塞同线程持久新案', async () => {
  const dir = makeTempDir('ovsr-r1-p1-4-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    // 1) 案 A 占稳持久线程 th-busy
    store.startCase({
      requestId: 'req-th-a',
      canonicalIntent: JSON.stringify({ k: 'a' }),
      caseId: 'case-th-a',
      runId: 'run-th-a',
      instanceId: 'sc-1',
      title: 'A',
      brief: 'A',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      inputPayload: { ephemeral: false },
    });
    store.updateRunBinding({ runId: 'run-th-a', instanceId: 'sc-1', binding: { threadId: 'th-busy' } });

    // 2) 案 B 在 commitRunSettlementAndAdvance 结算 unknown 并试图绑定 th-busy -> 必须抛 BUSY/session_busy（非 ERR_SQLITE_ERROR）且事务回滚
    store.startCase({
      requestId: 'req-th-b',
      canonicalIntent: JSON.stringify({ k: 'b' }),
      caseId: 'case-th-b',
      runId: 'run-th-b',
      instanceId: 'sc-1',
      title: 'B',
      brief: 'B',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      inputPayload: { ephemeral: false },
    });
    assert.throws(
      () =>
        store.commitRunSettlementAndAdvance({
          runId: 'run-th-b',
          instanceId: 'sc-1',
          status: 'unknown',
          reason: 'deadline_exceeded',
          bindingPatch: { threadId: 'th-busy' },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );
    assert.equal(store.queryRunStatus('run-th-b')?.status, 'starting', '冲突回滚后 run-th-b 状态必须保持未污染');

    // 3) 多成员 settleRunAndAdvanceWithSavepoint 同样对 unknown 结算做冲突校验
    const mc = store.startMultiMemberCase({
      requestId: 'req-th-m',
      caseId: 'case-th-m',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      planInput: {
        template: 'consult',
        title: 'M',
        brief: 'M',
        maxRuns: 4,
        independentReview: false,
        members: [{ id: 'c1', role: 'peer', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt', ephemeral: false }],
      },
    });
    assert.throws(
      () =>
        store.settleRunAndAdvanceWithSavepoint({
          runId: mc.runIds[0]!,
          instanceId: 'sc-1',
          status: 'unknown',
          reason: 'deadline_exceeded',
          bindingPatch: { threadId: 'th-busy' },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );

    // 4) preStartBlocked 携带真实线程证据：保留 binding.threadId 证据，sessionKey 必须保持 null
    store.startCase({
      requestId: 'req-pre-1',
      canonicalIntent: JSON.stringify({ k: 'pre' }),
      caseId: 'case-pre-1',
      runId: 'run-pre-1',
      instanceId: 'sc-1',
      title: 'Pre',
      brief: 'Pre',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      inputPayload: { ephemeral: false },
    });
    store.commitRunSettlementAndAdvance({
      runId: 'run-pre-1',
      instanceId: 'sc-1',
      status: 'blocked',
      reason: 'prestart_check_failed',
      preStartBlocked: true,
      bindingPatch: { threadId: 'th-pre-evidence' },
    });
    const preDetail = store.queryRunDetail('run-pre-1', 'internal_gather')!;
    assert.equal(preDetail.binding['threadId'], 'th-pre-evidence');
    assert.equal(preDetail.sessionKey, null, 'preStartBlocked 绝不可派生 codex-thread session_key');

    // 5) 活跃 ephemeral 轮绑定 th-iso 后，允许建立绑定 th-iso 的持久新案（不报 BUSY）
    store.startCase({
      requestId: 'req-eph-1',
      canonicalIntent: JSON.stringify({ k: 'eph' }),
      caseId: 'case-eph-1',
      runId: 'run-eph-1',
      instanceId: 'sc-1',
      title: 'Eph',
      brief: 'Eph',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      inputPayload: { ephemeral: true },
    });
    store.updateRunBinding({ runId: 'run-eph-1', instanceId: 'sc-1', binding: { threadId: 'th-iso', ephemeral: true } });

    const persistRes = store.startCase({
      requestId: 'req-pers-iso',
      canonicalIntent: JSON.stringify({ k: 'pers' }),
      caseId: 'case-pers-iso',
      runId: 'run-pers-iso',
      instanceId: 'sc-1',
      title: 'Persist',
      brief: 'Persist',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'read',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: makeWs(dir),
      sessionKey: 'codex-thread:th-iso',
      inputPayload: { ephemeral: false, threadId: 'th-iso' },
    });
    assert.equal(persistRes.replayed, false);
    assert.equal(store.queryRunDetail('run-pers-iso', 'internal_gather')?.sessionKey, 'codex-thread:th-iso');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1-P2#6：IpcClient.requestReload 命中服务端 /v1/admin/reload 返回 202 accepted', async () => {
  const dir = makeTempDir('ovsr-r1-p2-6-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const drivers = makeFakeDrivers((ctx) => ({
    runId: ctx.runId,
    capabilities: { stop: 'process' },
    endTurnReceived: false,
    wait: async () => ({ status: 'completed', reportText: 'ok' }),
    stop: async () => CLEAN_STOP_EVIDENCE,
    dispose: async () => {},
  }));
  const engine = new CaseEngine({ instanceId: 'sc-reload', store, drivers, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers, runsDir: path.join(dir, 'runs') });
  let drainTriggered = false;
  const server = await createSidecarHttpServer({
    host: '127.0.0.1',
    port: 0,
    instanceId: 'sc-reload',
    profile: 'next',
    startedAt: new Date().toISOString(),
    driverIds: ['agy-acp'],
    service,
    getActivityCounts: () => engine.getActivityCounts(),
    onDrainShutdown: async () => {
      drainTriggered = true;
    },
  });

  try {
    const client = new IpcClient({
      host: '127.0.0.1',
      port: server.port,
      expectedInstanceId: 'sc-reload',
      expectedProfile: 'next',
    });
    const res = await client.requestReload();
    assert.equal(res.ok, true);
    assert.equal(res.reloadState, 'accepted');
    assert.equal(res.statusCode, 202);
    await waitUntil(() => drainTriggered);
  } finally {
    await server.close();
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1-P2#7：execGitManaged 超时与输出超限统一走进程树强停，并诚实区分停稳与强杀超时', async () => {
  const dir = makeTempDir('ovsr-r1-git-managed-');
  const spawnedChildren: ChildProcess[] = [];
  const trackSpawn = (
    cmd: string,
    args: readonly string[],
    opts: { readonly cwd: string; readonly env: Record<string, string>; readonly windowsHide: boolean },
  ): ChildProcess => {
    const child = nodeSpawn(cmd, [...args.slice(2)], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: opts.windowsHide,
      detached: process.platform !== 'win32',
    });
    spawnedChildren.push(child);
    return child;
  };
  const killPidForcefully = async (pid: number) => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    return { exitCode: 0, timedOut: false };
  };
  const killGroupForcefully = (negPid: number, signal: NodeJS.Signals) => {
    try {
      process.kill(Math.abs(negPid), signal);
      return { ok: true };
    } catch {
      return { ok: true };
    }
  };
  try {
    const timeoutRes = await execGitManaged(dir, ['-e', 'setInterval(() => {}, 1000)'], {
      gitExe: process.execPath,
      timeoutMs: 100,
      stopBudgetMs: 2_000,
      execTaskkill: killPidForcefully,
      killGroup: killGroupForcefully,
      spawnFn: trackSpawn,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.errorCode, 'ETIMEDOUT');
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.stopConfirmed, true);
    assert.equal(timeoutRes.stopEvidence?.forced, true);
    assert.equal(timeoutRes.stopEvidence?.killExit, 0);
    assert.equal(timeoutRes.stopEvidence?.exitSeen, true);
    assert.equal(timeoutRes.stopEvidence?.closeSeen, true);

    const limitRes = await execGitManaged(
      dir,
      ['-e', 'const buf = "x".repeat(4096); setInterval(() => process.stdout.write(buf), 10);'],
      {
        gitExe: process.execPath,
        timeoutMs: 5_000,
        stopBudgetMs: 2_000,
        maxStdoutBytes: 2_048,
        execTaskkill: killPidForcefully,
        killGroup: killGroupForcefully,
        spawnFn: trackSpawn,
      },
    );
    assert.equal(limitRes.ok, false);
    assert.equal(limitRes.errorCode, 'EMSGSIZE');
    assert.equal(limitRes.stopConfirmed, true);
    assert.equal(limitRes.stopEvidence?.forced, true);

    const unconfirmedRes = await execGitManaged(dir, ['-e', 'setInterval(() => {}, 1000)'], {
      gitExe: process.execPath,
      platform: 'win32',
      timeoutMs: 80,
      stopBudgetMs: 400,
      execTaskkill: async () => ({ exitCode: null, timedOut: true }),
      spawnFn: trackSpawn,
    });
    assert.equal(unconfirmedRes.ok, false);
    assert.equal(unconfirmedRes.errorCode, 'ETIMEDOUT');
    assert.equal(unconfirmedRes.stopConfirmed, false);
    assert.equal(unconfirmedRes.stopEvidence?.forced, true);
    assert.equal(unconfirmedRes.stopEvidence?.residualRisk, 'kill_timeout');
    assert.match(unconfirmedRes.stderr, /未确认子进程停稳/);
  } finally {
    for (const child of spawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    await new Promise((r) => setTimeout(r, 80));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
