// process-tree 与 Batch 1 内核综合单测：覆盖四阶段停稳、重复 stop、end_turn 锁存、管道滞留、taskkill 0/128/超时、根先退子未退、崩溃恢复、空串角色、黑名单环境清洗与 discovery/回显披露。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAgyAcp } from '../../src/adapters/agy-acp.mjs';
import { createCodexGpt } from '../../src/adapters/codex-gpt.mjs';
import { createWorktreeManager, resolveGitExe } from '../../src/adapters/worktrees.mjs';
import { probeCodexExe } from '../../src/platform/codex-exe.mjs';
import { buildCodexEnv, connectCodexStdio, rejectHeadlessServerRequest } from '../../src/platform/codex-stdio.mjs';
import { discoverExecutableSync, isRunnableCandidateSync, resolveSpawnSpec } from '../../src/platform/discovery.mjs';
import { buildWorkerEnv } from '../../src/platform/fs-security.mjs';
import {
  DEFAULT_CLEANUP_BUDGET_MS,
  DEFAULT_FORCE_KILL_BUDGET_MS,
  DEFAULT_GRACEFUL_BUDGET_MS,
  DEFAULT_STOP_BUDGET_MS,
  createStopBudget,
  spawnManagedProcess,
  terminateProcessTree,
} from '../../src/platform/process-tree.mjs';
import { hasWorkerRoleEnv } from '../../src/shared/primitives.mjs';
import { parseExecutionSnapshot } from '../../src/shared/workers.mjs';
import { openStore } from '../../src/store/index.mjs';

function makeFakeChild({ pid = 4242, autoCloseOnExit = false } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig ?? 'SIGTERM');
    return true;
  };
  child.emitExit = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    if (autoCloseOnExit) {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code, signal);
    }
  };
  child.emitClose = (code = 0, signal = null) => {
    child.emit('close', code, signal);
  };
  return child;
}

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
    spawnFn: () => { throw new Error('ENOENT'); },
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
  const fakeChild = makeFakeChild({ pid: 9001, autoCloseOnExit: true });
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
  const c128 = makeFakeChild({ pid: 1280, autoCloseOnExit: true });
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
  const cTo = makeFakeChild({ pid: 1281, autoCloseOnExit: false });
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
  const cPipe = makeFakeChild({ pid: 1282, autoCloseOnExit: false });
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
  const fakePosix = makeFakeChild({ pid: 5566, autoCloseOnExit: false });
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

test('5. 真实子孙进程停稳实测（Windows taskkill /T /F 或 POSIX 进程组）', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-proc-tree-real-'));
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  try {
    const childScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid), 'utf8');
      process.stdout.write('READY\\n');
      setInterval(() => {}, 10000);
    `;
    const proc = spawnManagedProcess({
      exe: process.execPath,
      args: ['-e', childScript],
      cwd: tmpDir,
    });
    let ready = false;
    proc.child.stdout.on('data', (chunk) => {
      if (chunk.toString('utf8').includes('READY')) ready = true;
    });
    const deadline = Date.now() + 5_000;
    while (!ready && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!ready) {
      await proc.stop({ totalBudgetMs: 2_000 });
      t.skip('沙盒环境未能按时启动真实孙进程');
      return;
    }
    const ev = await proc.stop({
      cause: 'cancelled',
      totalBudgetMs: 4_000,
      gracefulBudgetMs: 200,
      forceKillBudgetMs: 3_000,
      cleanupBudgetMs: 800,
    });
    assert.equal(ev.forced, true);
    assert.equal(ev.exitSeen, true);
    const grandPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(Number.isInteger(grandPid) && grandPid > 0);
    // 短暂等待 OS 回收
    await new Promise((r) => setTimeout(r, 100));
    let grandAlive = false;
    try {
      process.kill(grandPid, 0);
      grandAlive = true;
    } catch {
      grandAlive = false;
    }
    assert.equal(grandAlive, false, '孙进程应已随进程树终止');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. end_turn 同步锁存防晚到 stop 覆写为 unknown/forced_stop，且不再发 session/cancel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-end-turn-latch-'));
  try {
    let cancelSent = 0;
    let fakeChild = null;
    const worktrees = {
      createIsolatedGeminiDir: () => {
        const d = path.join(tmpDir, 'gemini');
        fs.mkdirSync(d, { recursive: true });
        return d;
      },
      cleanupIsolatedGeminiDir: () => {},
      freezeReport: async ({ runId, reportText }) => ({
        reportPath: path.join(tmpDir, `${runId}-report.md`),
        reportBytes: Buffer.byteLength(reportText, 'utf8'),
        beforeEvidences: [],
      }),
    };
    const adapter = createAgyAcp({
      resolveExe: async () => 'fake-agy.exe',
      worktrees,
      totalStopBudgetMs: 300,
      cancelGraceMs: 80,
      forceKillBudgetMs: 140,
      cleanupBudgetMs: 80,
      spawnProcess: (opts) => {
        fakeChild = makeFakeChild({ pid: 7788, autoCloseOnExit: true });
        let buf = '';
        fakeChild.stdin.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
            } else if (msg.method === 'session/new') {
              fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-latch', configOptions: [] } })}\n`);
            } else if (msg.method === 'session/cancel') {
              cancelSent += 1;
            } else if (msg.method === 'session/prompt') {
              fakeChild.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: 'sess-latch', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终已完成报告' } } },
              })}\n`);
              // 返回 end_turn 但故意延迟进程退出，诱发关流尾延强停
              fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
            }
          }
        });
        return spawnManagedProcess({
          ...opts,
          platform: 'win32',
          spawnFn: () => fakeChild,
          execFileFn: (_f, _a, _o, cb) => {
            fakeChild.emitExit(1, null);
            cb(null, '', '');
            return {};
          },
        });
      },
    });
    const handle = adapter.start(
      {
        runId: 'run-latch-1',
        runsDir: tmpDir,
        project: { root: tmpDir },
        input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', title: 'latch test', prompt: 'do work' },
        executionProfile: { adapter: 'agy-acp', role: 'acp', model: 'gemini-4-carbon', thoughtLevel: 'high', mode: 'auto', access: 'workspace-write' },
      },
      { progress() {}, record: async () => {}, beforeSend: async () => {}, assertCurrent() {} },
    );
    await new Promise((r) => setTimeout(r, 40));
    await handle.stop();
    const outcome = await handle.done;
    assert.equal(outcome.status, 'completed', 'end_turn 已抵达且报告完整时，关流强停不得覆写为 unknown/forced_stop');
    assert.equal(outcome.reason, 'completed');
    assert.equal(cancelSent, 0, 'end_turn 锁存后晚到 stop 不得再发 session/cancel');
    assert.equal(outcome.result.stopEvidence.protocolStop, true);
    assert.equal(outcome.result.stopEvidence.forced, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. store.recover 崩溃恢复将在途 Run 诚实落 unknown / handle_lost，保留现场且不追杀旧 PID', () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-recover-')));
  try {
    const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
    const store = openStore({
      dbPath,
      runsDir: path.join(tmpDir, 'runs-v4'),
      instanceId: 'old-inst',
    });
    try {
      const created = store.startCase({
        project: { projectId: 'proj-a', root: tmpDir },
        input: {
          action: 'start',
          requestId: 'req-crash-1',
          template: 'single',
          projectPath: tmpDir,
          brief: 'unfinished',
          members: [{ id: 'm1', profile: 'worker' }],
          workspace: { mode: 'direct' },
        },
      });
      const runId = created.receipt.runId;
      store.recover({ instanceId: 'new-inst' });
      const row = store.getRun(runId);
      assert.equal(row.status, 'unknown');
      assert.equal(row.reason, 'handle_lost');
      assert.equal(row.releasedAt, null);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. 空串/纯空白 AGY_OVERSEER_WORKER_ROLE 不误判，黑名单环境清洗保留代理/证书/工具链，且 codex-stdio 暴露 interaction_unavailable', async () => {
  assert.equal(hasWorkerRoleEnv({}), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '   \t  ' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: 'acp' }), true);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: 'gpt' }), true);

  const rawEnv = {
    PATH: 'C:\\Tools',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1',
    NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem',
    CARGO_HOME: 'C:\\cargo',
    GOPATH: 'C:\\go',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    PLUGIN_ROOT: 'C:\\plugin',
    PLUGIN_DATA: 'C:\\plugin-data',
    PLUGIN_CUSTOM_TOKEN: 'secret-plugin',
    agy_overseer_worker_role: 'stale',
  };
  for (const [env, expectedRole] of [
    [buildWorkerEnv(rawEnv), 'acp'],
    [buildCodexEnv(rawEnv), 'gpt'],
  ]) {
    assert.equal(env.AGY_OVERSEER_WORKER_ROLE, expectedRole);
    assert.equal(env.agy_overseer_worker_role, undefined);
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
    assert.equal(env.NODE_EXTRA_CA_CERTS, 'C:\\certs\\corp.pem');
    assert.equal(env.CARGO_HOME, 'C:\\cargo');
    assert.equal(env.GOPATH, 'C:\\go');
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(env.ANTIGRAVITY_LS_ADDRESS, undefined);
    assert.equal(env.PLUGIN_ROOT, undefined);
    assert.equal(env.PLUGIN_DATA, undefined);
    assert.equal(env.PLUGIN_CUSTOM_TOKEN, undefined);
  }

  // codex-stdio 收到无头服务端交互请求：不替用户批准或拒答，返回 -32000 interaction_unavailable 并暴露告警
  const reqRes = rejectHeadlessServerRequest({ method: 'item/commandExecution/requestApproval' });
  assert.equal(reqRes.error?.code, -32000);
  assert.match(reqRes.error?.message, /interaction_unavailable/);

  const seenWarnings = [];
  const fakeCodex = makeFakeChild({ pid: 3344, autoCloseOnExit: true });
  const sentReplies = [];
  fakeCodex.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) sentReplies.push(JSON.parse(line));
    }
  });
  const conn = connectCodexStdio({
    exe: 'codex.exe',
    cwd: os.tmpdir(),
    spawnFn: () => fakeCodex,
    onWarning: (code) => seenWarnings.push(code),
    closeGraceMs: 50,
    killWaitMs: 50,
  });
  fakeCodex.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'item/fileChange/requestApproval', params: {} })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seenWarnings, ['interaction_unavailable']);
  assert.deepEqual(conn.getWarnings(), ['interaction_unavailable']);
  assert.equal(sentReplies[0].id, 77);
  assert.equal(sentReplies[0].error.code, -32000);
  fakeCodex.emitExit(0, null);
  const closeRes = await conn.close();
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.stopEvidence.exitSeen, true);
});

test('9. discovery.mjs 兼容 Scoop/Winget/WindowsApps/symlink/8.3/arm64/.cmd 与 parseExecutionSnapshot 回显披露', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-disc-'));
  try {
    const scoopShim = path.join(tmpDir, 'scoop', 'shims', 'agy.cmd');
    fs.mkdirSync(path.dirname(scoopShim), { recursive: true });
    fs.writeFileSync(scoopShim, '@echo off\n', 'utf8');
    const hit = discoverExecutableSync({
      names: ['agy'],
      env: { SCOOP: path.join(tmpDir, 'scoop'), LOCALAPPDATA: '', PATH: '' },
      platform: 'win32',
    });
    assert.equal(hit, scoopShim);

    const spec = resolveSpawnSpec(scoopShim, ['acp', '--gemini-dir', 'C:\\tmp\\g dir'], { platform: 'win32' });
    assert.equal(spec.isCmdShim, true);
    assert.equal(spec.windowsVerbatimArguments, true);
    assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);

    // windows-arm64 Codex 扩展位发现
    const armExe = path.join(tmpDir, '.vscode', 'extensions', 'openai.chatgpt-1.0.0', 'bin', 'windows-arm64', 'codex.exe');
    fs.mkdirSync(path.dirname(armExe), { recursive: true });
    fs.writeFileSync(armExe, 'MZ', 'utf8');
    const probe = await probeCodexExe({
      env: { USERPROFILE: tmpDir, LOCALAPPDATA: path.join(tmpDir, 'empty'), PATH: '' },
      platform: 'win32',
      arch: 'arm64',
      execFile: (_f, _a, _o, cb) => {
        queueMicrotask(() => cb(null, ''));
        return { kill() {} };
      },
    });
    assert.equal(probe.exe, armExe);

    // parseExecutionSnapshot：mode/access 可选 + requested/observed 披露 + 兼读旧 v2.6 快照
    const v3Snap = parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'worker',
      label: 'Carbon 主力',
      registryRevision: 2,
      adapter: 'agy-acp',
      role: 'acp',
      model: 'gemini-4-carbon',
      thoughtLevel: 'high',
      requested: { model: 'gemini-4-carbon', effort: 'high', mode: 'auto' },
      observed: { model: 'gemini-helium', effort: 'medium', mode: 'default' },
    });
    assert.ok(v3Snap);
    assert.equal(v3Snap.observed.model, 'gemini-helium');
    assert.equal(v3Snap.mode, undefined);
    assert.equal(v3Snap.access, undefined);

    const legacySnap = parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'worker',
      label: 'Carbon 主力',
      registryRevision: 1,
      adapter: 'agy-acp',
      role: 'acp',
      model: 'gemini-4-carbon',
      thoughtLevel: 'high',
      mode: 'auto',
      access: 'workspace-write',
    });
    assert.ok(legacySnap);
    assert.equal(legacySnap.mode, 'auto');
    assert.equal(legacySnap.access, 'workspace-write');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. 盲审回归 P0-1 & P1-1 & P1-5：已送达缺终帧/dispose/超时诚实落 unknown、异步 spawn 失败速返 failed、skipGracefulWait 不腰斩强杀预算', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-b1-p01-'));
  try {
    const projectDir = path.join(tmpDir, 'proj');
    const runsDir = path.join(tmpDir, 'runs');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const runScenario = async ({ mode }) => {
      let fakeChild = null;
      let promptSentResolve;
      const promptSent = new Promise((r) => { promptSentResolve = r; });
      const recordedTypes = [];

      const worktrees = {
        createIsolatedGeminiDir: () => {
          const d = path.join(tmpDir, `gemini-${mode}`);
          fs.mkdirSync(d, { recursive: true });
          return d;
        },
        cleanupIsolatedGeminiDir: () => {},
        freezeReport: async ({ runId, reportText }) => ({
          reportPath: path.join(tmpDir, `${runId}-report.md`),
          reportBytes: Buffer.byteLength(reportText, 'utf8'),
          beforeEvidences: [],
        }),
      };

      const adapter = createAgyAcp({
        resolveExe: async () => 'C:\\fake\\agy.exe',
        worktrees,
        spawnProcess: () => {
          fakeChild = makeFakeChild({ pid: mode === 'async_spawn_error' ? null : 9191, autoCloseOnExit: true });
          const managed = spawnManagedProcess({
            exe: 'C:\\fake\\agy.exe',
            args: ['acp'],
            spawnFn: () => fakeChild,
          });
          if (mode === 'async_spawn_error') {
            setImmediate(() => {
              const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
              fakeChild.emit('error', err);
            });
            return managed;
          }
          fakeChild.stdin.on('end', () => {
            setImmediate(() => {
              fakeChild.stdout.end();
              fakeChild.emitExit(0, null);
            });
          });
          let buf = '';
          fakeChild.stdin.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line);
              if (msg.method === 'initialize') {
                fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
              } else if (msg.method === 'session/new') {
                fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-reg' } })}\n`);
              } else if (msg.method === 'session/set_config_option') {
                fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })}\n`);
              } else if (msg.method === 'session/prompt') {
                promptSentResolve(msg.id);
                if (mode === 'non_end_turn') {
                  fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens' } })}\n`);
                }
              } else if (msg.method === 'session/close') {
                fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
                setImmediate(() => {
                  fakeChild.stdout.end();
                  fakeChild.emitExit(0, null);
                });
              }
            }
          });
          return managed;
        },
        cancelGraceMs: 80,
        closeGraceMs: 60,
        forceKillBudgetMs: 120,
        cleanupBudgetMs: 60,
        totalStopBudgetMs: 360,
        rpcTimeoutMs: 500,
      });

      const handle = adapter.start(
        {
          runId: `run-${mode}`,
          project: { id: 'p', root: projectDir },
          runsDir,
          purpose: 'research',
          input: { purpose: 'research', profile: 'worker', isolation: 'direct', prompt: 'test', title: mode },
          ...(mode === 'deadline' ? { deadlineAt: Date.now() + 90 } : {}),
        },
        {
          assertCurrent() {},
          async beforeSend() {},
          async record(ev) {
            recordedTypes.push(ev.type);
            if (mode === 'dispose_before_send' && ev.type === 'bound') {
              void handle.dispose();
            }
          },
          progress() {},
        },
      );

      if (mode === 'stop_no_cancel_frame') {
        await promptSent;
        await handle.stop();
      } else if (mode === 'dispose_after_send') {
        await promptSent;
        await handle.dispose();
      }

      const out = await handle.done;
      return { out, recordedTypes };
    };

    const s1 = await runScenario({ mode: 'stop_no_cancel_frame' });
    assert.equal(s1.out.status, 'unknown');
    assert.equal(s1.out.reason, 'stop_without_terminal_frame');

    const s2 = await runScenario({ mode: 'dispose_after_send' });
    assert.equal(s2.out.status, 'unknown');
    assert.equal(s2.out.reason, 'disposed');

    const s3 = await runScenario({ mode: 'dispose_before_send' });
    assert.equal(s3.out.status, 'cancelled');
    assert.equal(s3.out.reason, 'cancelled_before_send');

    const s4 = await runScenario({ mode: 'non_end_turn' });
    assert.equal(s4.out.status, 'unknown');
    assert.equal(s4.out.reason, 'missing_terminal_frame');

    const s5 = await runScenario({ mode: 'deadline' });
    assert.equal(s5.out.status, 'unknown');
    assert.equal(s5.out.reason, 'deadline_exceeded');

    const t0 = Date.now();
    const s6 = await runScenario({ mode: 'async_spawn_error' });
    assert.equal(s6.out.status, 'failed');
    assert.equal(s6.out.reason, 'ENOENT');
    assert.ok(Date.now() - t0 < 400, '异步 spawn 失败应立即收敛，不得等 RPC 超时');

    // P1-5：skipGracefulWait: true 时强制将 gracefulBudgetMs 置 0，保留完整强杀预算
    let observedKillTimeout = null;
    const childBudget = makeFakeChild({ pid: 9595, autoCloseOnExit: true });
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. 盲审回归 P0-2 & P1-2 & P2-3：resolveSpawnSpec 转义 = , ; % \\% 与空串、拒双引号/换行，支持真实 .cmd Git shim 且 WindowsApps 排除目录', async () => {
  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['status\necho bad'], { platform: 'win32' }), /换行|空字节/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['a\rb'], { platform: 'win32' }), /换行|空字节/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\"bad".cmd', [], { platform: 'win32' }), /双引号/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['say "a&calc"'], { platform: 'win32' }), /双引号/);

  // WindowsApps 兜底 lstat 必须排除目录
  const fakeWinAppsDirFs = {
    statSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    lstatSync: () => ({ isDirectory: () => true, isFile: () => false }),
  };
  assert.equal(
    isRunnableCandidateSync('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\subdir', {
      fsImpl: fakeWinAppsDirFs,
      platform: 'win32',
    }),
    false,
  );

  if (process.platform === 'win32') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-cmd-shim-'));
    try {
      const helperJs = path.join(tmpDir, 'echo.mjs');
      const shimCmd = path.join(tmpDir, 'echo-args.cmd');
      fs.writeFileSync(helperJs, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
      fs.writeFileSync(shimCmd, `@echo off\r\n"${process.execPath}" "${helperJs}" %*\r\n`);

      const testArgs = [
        '--include-default-customizations=false',
        'a,b;c',
        '',
        'space arg',
        'C:\\trailing\\',
        'C:\\dir\\%OVSR_SECRET_VAR%',
        'C:\\dir\\\\%OVSR_SECRET_VAR%\\tail\\',
        '%OVSR_SECRET_VAR%',
        'x & echo BAD',
      ];
      const spec = resolveSpawnSpec(shimCmd, testArgs, { platform: 'win32' });
      const res = spawnSync(spec.exe, spec.args, {
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        encoding: 'utf8',
        env: { ...process.env, OVSR_SECRET_VAR: 'EXPANDED' },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout.trim()), testArgs);

      // 真实通过 worktrees.createWorktreeManager 执行 .cmd git shim（传 resolveExe 并校验 marker 证明确已运行 shim）
      const realGit = resolveGitExe();
      const gitShim = path.join(tmpDir, 'git-shim.cmd');
      const shimMarker = path.join(tmpDir, 'shim-ran.txt');
      fs.writeFileSync(gitShim, `@echo off\r\necho ran > "${shimMarker}"\r\n"${realGit}" %*\r\n`);
      const wt = createWorktreeManager({ resolveExe: () => gitShim });
      const probe = await wt.inspectGitStatus(tmpDir);
      assert.equal(fs.existsSync(shimMarker), true, '必须实际经由 .cmd git shim 执行而非回退默认 git.exe');
      assert.equal(probe.ok, true);
      assert.equal(probe.isGitRepo, false);
      assert.equal(typeof probe.entries, 'object');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('12. 盲审回归 P0-3 & P1-3：Codex 显式目标投递前 thread/read 报错阻断且不发 turn/start、codex-stdio 跨线程不串告警且兜底携带载荷', async () => {
  // P0-3: hasExplicitTarget === true 时，非 -32601 的 thread/read 错误必须落 unknown / pre_send_check_failed，不得绕过发 turn/start
  let turnStartCalled = false;
  let threadStartModel = null;
  const fakeConn = {
    onEvent() {},
    onRequest() {},
    onClose() {},
    async request(method, params) {
      if (method === 'initialize') return {};
      if (method === 'thread/start') {
        threadStartModel = params?.model ?? null;
        return { thread: { id: 'thr-p03' }, model: 'gpt-5', reasoningEffort: 'high' };
      }
      if (method === 'thread/read') throw new Error('ETIMEDOUT reading thread');
      if (method === 'turn/start') {
        turnStartCalled = true;
        return { turn: { id: 'turn-should-not-run' } };
      }
      return {};
    },
    notify() {},
    async close() { return { ok: true, exited: true }; },
  };
  const gpt = createCodexGpt({
    resolveExe: async () => 'C:\\fake\\codex.exe',
    connect: async () => fakeConn,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-b1-p03-'));
  try {
    const h = gpt.start(
      {
        runId: 'run-p03',
        project: { id: 'p', root: tmpDir },
        runsDir: tmpDir,
        purpose: 'research',
        executionProfile: { model: 'gpt-5', thoughtLevel: 'high' },
        input: { prompt: 'hello', title: 'p03' },
      },
      { assertCurrent() {}, async beforeSend() {}, async record() {}, progress() {} },
    );
    const out = await h.done;
    assert.equal(threadStartModel, 'gpt-5', '必须走显式目标分支（hasExplicitTarget === true）');
    assert.equal(turnStartCalled, false, 'thread/read 真实报错时严禁绕过直接调用 turn/start');
    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'pre_send_check_failed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // P1-3: 自定义 onRequest 处理异线程交互请求返回 -32000 interaction_unavailable 时，codex-stdio 不得越权触发 onWarning；
  // 无 onRequest 兜底时须触发 onWarning 并附带 { method, params }，且严禁在单测中调用真实 taskkill
  const seenWarnings = [];
  const fakeChild = makeFakeChild({ pid: 7373, autoCloseOnExit: true });
  fakeChild.stdin.on('end', () => setImmediate(() => fakeChild.emitExit(0, null)));
  const conn = await connectCodexStdio({
    exe: 'C:\\fake\\codex.exe',
    cwd: process.cwd(),
    closeGraceMs: 30,
    killWaitMs: 30,
    spawnFn: () => fakeChild,
    execFileFn: () => {
      throw new Error('单测严禁触发真实 taskkill');
    },
    onWarning: (code, detail) => seenWarnings.push({ code, detail }),
  });
  conn.onRequest((msg) => {
    if (msg.id === 42) {
      return { error: { code: -32000, message: 'interaction_unavailable: foreign thread' } };
    }
    return undefined;
  });
  fakeChild.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'other-thread', turnId: 'other-turn' },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seenWarnings, [], '自定义 onRequest 已接管时传输层不得无条件触发 onWarning');

  // !handled 兜底路径应触发 onWarning 并透传 { method, params }
  fakeChild.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 43,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr-fallback', turnId: 'turn-fallback' },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seenWarnings.length, 1);
  assert.equal(seenWarnings[0].code, 'interaction_unavailable');
  assert.equal(seenWarnings[0].detail?.method, 'item/fileChange/requestApproval');
  assert.equal(seenWarnings[0].detail?.params?.threadId, 'thr-fallback');
  await conn.close();
});
