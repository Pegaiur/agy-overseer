// tests/integration/test-process-primitives.test.ts — tests/support/test-process.ts 真实子进程集成测试

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tryAcquireSidecarKernelMutex } from '@ovsr/platform';
import { makeRealTempDir, rmTempDirSafe } from '../support/test-fs.ts';
import {
  createStdioJsonRpcClient,
  killAndWaitChild,
  killPidAndWait,
  runTeardown,
  stopDetachedSidecarByDataDir,
  waitForChildExit,
} from '../support/test-process.ts';
import { TestTimeoutError, waitUntil } from '../support/test-wait.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KERNEL_MUTEX_URL = pathToFileURL(
  path.join(REPO_ROOT, 'packages', 'platform', 'src', 'kernel-mutex.ts'),
).href;

function spawnNodeInline(code: string, options: { readonly detached?: boolean; readonly stdio?: 'pipe' | 'ignore' } = {}): ChildProcess {
  return spawn(process.execPath, ['-e', code], {
    detached: options.detached ?? false,
    stdio: options.stdio ?? 'pipe',
  });
}

async function isMutexHeld(dataDir: string): Promise<boolean> {
  const res = await tryAcquireSidecarKernelMutex(dataDir);
  if (!res.acquired) return true;
  await res.handle.release();
  return false;
}

test('waitForChildExit 与 killAndWaitChild 正确识别正常退出/信号退出、有界强杀并支持 taskkill 失败与超时降级 SIGKILL', async () => {
  // 1. 正常退出（exitCode === 0）：即时识别且绝不强杀
  const normalChild = spawnNodeInline('process.exit(0);');
  const normalRes = await waitForChildExit(normalChild, 4_000);
  assert.equal(normalRes.exitCode, 0);
  assert.equal(normalRes.signalCode, null);
  assert.equal(normalRes.closeSeen, true);
  const normalKill = await killAndWaitChild(normalChild, { timeoutMs: 1_000 });
  assert.equal(normalKill.killed, false);

  // 2. 信号退出（signalCode !== null）：有界等待 exit 后即时识别且绝不挂死（含未消费 stdout 管道）
  const sigChild = spawnNodeInline('process.stdout.write("buffered"); setInterval(() => {}, 1000);');
  try {
    sigChild.kill('SIGKILL');
    await waitForChildExit(sigChild, 4_000, {
      waitForClose: false,
      kind: 'cleanup',
      label: '等待信号强杀实验子进程触发 exit',
    });
    assert.equal(sigChild.exitCode, null);
    assert.ok(sigChild.signalCode !== null);
    const sigKill = await killAndWaitChild(sigChild, { timeoutMs: 2_000 });
    assert.equal(sigKill.killed, false);
    assert.equal(sigKill.usedFallbackKill, false);
    assert.equal(sigKill.closeSeen, true);
  } finally {
    await killAndWaitChild(sigChild, { timeoutMs: 4_000 });
  }

  // 3. 存活子进程 waitForChildExit(kind='business') 超期抛 business 超时，随后有界强杀回收
  const hangChild = spawnNodeInline('setInterval(() => {}, 1000);');
  try {
    await assert.rejects(
      () => waitForChildExit(hangChild, 120, { kind: 'business', label: 'wait-hang' }),
      (err: unknown) =>
        err instanceof TestTimeoutError && err.kind === 'business' && err.label === 'wait-hang',
    );
    const killed = await killAndWaitChild(hangChild, { timeoutMs: 4_000 });
    assert.equal(killed.killed, true);
    assert.equal(killed.closeSeen, true);
  } finally {
    await killAndWaitChild(hangChild, { timeoutMs: 4_000 });
  }

  // 4. 模拟 Windows taskkill 非零失败 -> 自动降级 child.kill('SIGKILL') 回收
  const tkFailChild = spawnNodeInline('setInterval(() => {}, 1000);');
  let tkFailCalls = 0;
  try {
    const res = await killAndWaitChild(tkFailChild, {
      platform: 'win32',
      timeoutMs: 4_000,
      taskkillRunner: async () => {
        tkFailCalls += 1;
        return { ok: false, timedOut: false, exitCode: 1 };
      },
    });
    assert.equal(tkFailCalls, 1);
    assert.equal(res.killed, true);
    assert.equal(res.usedFallbackKill, true);
    assert.equal(res.closeSeen, true);
  } finally {
    await killAndWaitChild(tkFailChild, { timeoutMs: 4_000 });
  }

  // 5. 模拟 Windows taskkill 悬挂超时 -> 触发本地超时竞争并自动降级 child.kill('SIGKILL') 回收
  const tkTimeoutChild = spawnNodeInline('setInterval(() => {}, 1000);');
  try {
    const res = await killAndWaitChild(tkTimeoutChild, {
      platform: 'win32',
      timeoutMs: 2_000,
      taskkillTimeoutMs: 120,
      taskkillRunner: async () => await new Promise(() => {}),
    });
    assert.equal(res.killed, true);
    assert.equal(res.usedFallbackKill, true);
    assert.equal(res.closeSeen, true);
  } finally {
    await killAndWaitChild(tkTimeoutChild, { timeoutMs: 4_000 });
  }

  // 6. 模拟 Windows taskkill 直接 reject -> 仍降级 child.kill('SIGKILL') 回收
  const tkRejectChild = spawnNodeInline('setInterval(() => {}, 1000);');
  try {
    const res = await killAndWaitChild(tkRejectChild, {
      platform: 'win32',
      timeoutMs: 4_000,
      taskkillRunner: async () => {
        throw new Error('taskkill-rejected');
      },
    });
    assert.equal(res.killed, true);
    assert.equal(res.usedFallbackKill, true);
    assert.equal(res.closeSeen, true);
  } finally {
    await killAndWaitChild(tkRejectChild, { timeoutMs: 4_000 });
  }
});

test('killPidAndWait 支持 taskkill 失败/reject 降级、ESRCH 收敛与超期抛 cleanup 超时', async () => {
  const child = spawnNodeInline('setInterval(() => {}, 1000);');
  const pid = child.pid!;
  try {
    // 模拟 taskkill 返回 ok:true 但未真杀，验证等待超时抛 TestTimeoutError(kind='cleanup')
    await assert.rejects(
      () =>
        killPidAndWait(pid, {
          platform: 'win32',
          timeoutMs: 150,
          taskkillRunner: async () => ({ ok: true }),
        }),
      (err: unknown) => err instanceof TestTimeoutError && err.kind === 'cleanup' && err.timeoutMs === 150,
    );

    // 模拟 taskkill 失败 -> 降级 process.kill(pid, 'SIGKILL') 并收敛至 ESRCH
    const res = await killPidAndWait(pid, {
      platform: 'win32',
      timeoutMs: 4_000,
      taskkillRunner: async () => ({ ok: false, timedOut: false, exitCode: 5 }),
    });
    assert.equal(res.killed, true);
    assert.equal(res.usedFallbackKill, true);

    await waitForChildExit(child, 2_000, { destroyStreamsOnExit: true });
    // 已退出 PID 不再重复杀
    const again = await killPidAndWait(pid, { timeoutMs: 500 });
    assert.equal(again.killed, false);
  } finally {
    await killAndWaitChild(child, { timeoutMs: 4_000 });
  }

  // 模拟 taskkill 直接 reject -> 仍降级 process.kill(pid, 'SIGKILL')
  const rejectChild = spawnNodeInline('setInterval(() => {}, 1000);');
  try {
    const res = await killPidAndWait(rejectChild.pid!, {
      platform: 'win32',
      timeoutMs: 4_000,
      taskkillRunner: async () => {
        throw new Error('taskkill-pid-rejected');
      },
    });
    assert.equal(res.killed, true);
    assert.equal(res.usedFallbackKill, true);
    await waitForChildExit(rejectChild, 2_000, { destroyStreamsOnExit: true });
  } finally {
    await killAndWaitChild(rejectChild, { timeoutMs: 4_000 });
  }
});

function buildDelayedLockHolderScript(dataDir: string, delayMs: number): string {
  return [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `import { tryAcquireSidecarKernelMutex } from ${JSON.stringify(KERNEL_MUTEX_URL)};`,
    `const dataDir = ${JSON.stringify(dataDir)};`,
    `const delayMs = ${delayMs};`,
    `if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));`,
    // 对齐生产 lock.ts 竞争语义：探测方短暂占锁时继续重试，避免竞态误退
    `const deadline = Date.now() + 5_000;`,
    `let res;`,
    `for (;;) {`,
    `  res = await tryAcquireSidecarKernelMutex(dataDir);`,
    `  if (res.acquired) break;`,
    `  if (Date.now() >= deadline) process.exit(2);`,
    `  await new Promise((r) => setTimeout(r, 10));`,
    `}`,
    `fs.mkdirSync(dataDir, { recursive: true });`,
    `fs.writeFileSync(path.join(dataDir, 'sidecar.lock'), JSON.stringify({ pid: process.pid, instanceId: 'test-holder', profile: 'next', createdAt: new Date().toISOString() }), 'utf8');`,
    `setInterval(() => {}, 1000);`,
  ].join('\n');
}

function spawnDetachedLockHolder(dataDir: string, delayMs: number): ChildProcess {
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', buildDelayedLockHolderScript(dataDir, delayMs)],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
  return child;
}

test('stopDetachedSidecarByDataDir 覆盖窗内捕获、窗外晚到 Fail-Closed、未知 PID 已持锁与未启动四类场景', async () => {
  // (a) 窗内捕获：delayed detached 子进程在 preLockProbeMs 内持锁并写 sidecar.lock
  {
    const rootDir = makeRealTempDir('ovsr-proc-inwin-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const holder = spawnDetachedLockHolder(dataDir, 150);
    try {
      const stopRes = await stopDetachedSidecarByDataDir(dataDir, {
        lazyStartAttempted: true,
        preLockProbeMs: 2_000,
        timeoutMs: 4_000,
      });
      assert.equal(stopRes.status, 'stopped');
      assert.equal(stopRes.pid, holder.pid);
      assert.equal(await isMutexHeld(dataDir), false);
      await waitForChildExit(holder, 2_000);
    } finally {
      await killAndWaitChild(holder, { timeoutMs: 4_000 });
      await rmTempDirSafe(rootDir);
    }
  }

  // (b) 窗外晚到持锁：短 preLockProbeMs 期满仍未见 PID/锁，默认 Fail-Closed 抛 cleanup 超时并跳过 Phase 2 删目录
  {
    const rootDir = makeRealTempDir('ovsr-proc-late-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const holder = spawnDetachedLockHolder(dataDir, 450);
    try {
      await assert.rejects(
        () =>
          runTeardown({
            stopProcesses: [
              () =>
                stopDetachedSidecarByDataDir(dataDir, {
                  lazyStartAttempted: true,
                  preLockProbeMs: 120,
                  timeoutMs: 2_000,
                }),
            ],
            removeDirs: [rootDir],
          }),
        (err: unknown) =>
          err instanceof AggregateError &&
          err.errors.some(
            (item) => item instanceof TestTimeoutError && item.kind === 'cleanup',
          ),
      );
      assert.equal(fs.existsSync(rootDir), true, '窗外晚到场景下 Phase 1 失败必须阻止 Phase 2 删目录');
      // 确认实验子进程确会在窗外晚到持锁，随后用已知句柄彻底回收
      await waitUntil(() => isMutexHeld(dataDir), { timeoutMs: 3_000, label: 'late-holder-acquired' });
    } finally {
      await killAndWaitChild(holder, { timeoutMs: 4_000 });
      await rmTempDirSafe(rootDir);
    }
  }

  // (c) 已持锁/已写盘但 knownPid 未赋值
  {
    const rootDir = makeRealTempDir('ovsr-proc-nopid-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const holder = spawnDetachedLockHolder(dataDir, 0);
    try {
      await waitUntil(
        () => fs.existsSync(path.join(dataDir, 'sidecar.lock')) && isMutexHeld(dataDir),
        { timeoutMs: 3_000, label: 'holder-ready' },
      );
      const stopRes = await stopDetachedSidecarByDataDir(dataDir, {
        knownPid: undefined,
        lazyStartAttempted: true,
        timeoutMs: 4_000,
      });
      assert.equal(stopRes.status, 'stopped');
      assert.equal(stopRes.pid, holder.pid);
      assert.equal(await isMutexHeld(dataDir), false);
    } finally {
      await killAndWaitChild(holder, { timeoutMs: 4_000 });
      await rmTempDirSafe(rootDir);
    }
  }

  // (d) 确实未启动（lazyStartAttempted: false）：零空等返回 not_started 并放行 Phase 2 删目录
  {
    const rootDir = makeRealTempDir('ovsr-proc-notstarted-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const startedAt = Date.now();
    const stopRes = await stopDetachedSidecarByDataDir(dataDir, {
      lazyStartAttempted: false,
      preLockProbeMs: 5_000,
    });
    const elapsedMs = Date.now() - startedAt;
    assert.deepEqual(stopRes, { status: 'not_started', pid: null });
    assert.ok(elapsedMs < 1_000, `lazyStartAttempted: false 应零空等返回，实耗 ${elapsedMs}ms`);

    await runTeardown({
      stopProcesses: [() => stopDetachedSidecarByDataDir(dataDir, { lazyStartAttempted: false })],
      removeDirs: [rootDir],
    });
    assert.equal(fs.existsSync(rootDir), false);
  }

  // (e) 旧死亡 PID 残留 + 新懒启进程延迟持锁：不得因旧 PID 已死跳过预持锁探测窗，必须捕获并停稳新实例
  {
    const rootDir = makeRealTempDir('ovsr-proc-stale-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // 构造真实已退出的旧实例 A PID，并写入残留运行态与锁文件
    const deadChild = spawnNodeInline('process.exit(0);');
    await waitForChildExit(deadChild, 4_000);
    const deadPid = deadChild.pid!;
    fs.writeFileSync(
      path.join(dataDir, 'sidecar-runtime.json'),
      JSON.stringify({ pid: deadPid, host: '127.0.0.1', port: 1, instanceId: 'old-dead', profile: 'next', ipcMajor: 4 }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, 'sidecar.lock'),
      JSON.stringify({ pid: deadPid, instanceId: 'old-dead', profile: 'next', createdAt: new Date().toISOString() }),
      'utf8',
    );

    const newHolder = spawnDetachedLockHolder(dataDir, 150);
    try {
      const stopRes = await stopDetachedSidecarByDataDir(dataDir, {
        lazyStartAttempted: true,
        preLockProbeMs: 2_000,
        timeoutMs: 4_000,
      });
      assert.equal(stopRes.status, 'stopped');
      assert.equal(stopRes.pid, newHolder.pid);
      assert.notEqual(stopRes.pid, deadPid);
      assert.equal(await isMutexHeld(dataDir), false);
      await waitForChildExit(newHolder, 2_000);
    } finally {
      await killAndWaitChild(newHolder, { timeoutMs: 4_000 });
      await rmTempDirSafe(rootDir);
    }
  }

  // (f) 已知本次启动的 knownPid 且其已正常退出（ESRCH）并释放内核锁：即使 lazyStartAttempted: true 也立即返回 stopped，不误报超时
  {
    const rootDir = makeRealTempDir('ovsr-proc-known-dead-');
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const exitedChild = spawnNodeInline('process.exit(0);');
    await waitForChildExit(exitedChild, 4_000);
    const knownDeadPid = exitedChild.pid!;
    try {
      const startedAt = Date.now();
      const stopRes = await stopDetachedSidecarByDataDir(dataDir, {
        knownPid: knownDeadPid,
        lazyStartAttempted: true,
        preLockProbeMs: 3_000,
      });
      const elapsedMs = Date.now() - startedAt;
      assert.deepEqual(stopRes, { status: 'stopped', pid: knownDeadPid });
      assert.ok(elapsedMs < 1_000, `已退出 knownPid 应立即返回 stopped，实耗 ${elapsedMs}ms`);
    } finally {
      await rmTempDirSafe(rootDir);
    }
  }
});

test('runTeardown Phase 1 独立清理失败互不阻断，但跳过 Phase 2 删目录并抛出聚合错误', async () => {
  const rootDir = makeRealTempDir('ovsr-proc-teardown-');
  const sentinel = new Error('process-A-stop-failed');
  let bCleaned = false;
  try {
    await assert.rejects(
      () =>
        runTeardown({
          stopProcesses: [
            async () => {
              throw sentinel;
            },
            async () => {
              await new Promise((r) => setTimeout(r, 20));
              bCleaned = true;
            },
          ],
          removeDirs: [rootDir],
        }),
      (err: unknown) => err instanceof AggregateError && err.errors.includes(sentinel),
    );
    assert.equal(bCleaned, true, '进程 A 失败不得阻断独立进程 B 清理');
    assert.equal(fs.existsSync(rootDir), true, 'Phase 1 失败必须跳过 Phase 2 删目录');
  } finally {
    await rmTempDirSafe(rootDir);
  }
});

test('createStdioJsonRpcClient 覆盖逐字节 UTF-8/尾帧、hasSentToolCall、stdout排空拒绝、rpc超时与 timeoutSec Fail-Fast', async () => {
  const childScript = [
    `import readline from 'node:readline';`,
    `const rl = readline.createInterface({ input: process.stdin });`,
    `rl.on('line', async (line) => {`,
    `  const msg = JSON.parse(line);`,
    `  if (msg.method === 'initialize') {`,
    `    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: '你好世界🚀协作✅' } }) + '\\n', 'utf8');`,
    `    for (let i = 0; i < body.length; i += 1) { process.stdout.write(body.subarray(i, i + 1)); }`,
    `  } else if (msg.method === 'tools/call') {`,
    `    if (msg.params?.name === 'tail_and_exit') {`,
    `      const tail = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { ok: true, data: '尾帧🎯' } } }), 'utf8');`,
    `      process.stdout.write(tail, () => process.exit(0));`,
    `    } else if (msg.params?.name === 'crash_no_reply') {`,
    `      process.stderr.write('boom-中文摘要', () => process.exit(17));`,
    `    } else if (msg.params?.name === 'truncated_tail_then_exit') {`,
    `      process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"res');`,
    `      process.stdout.end();`,
    `      setTimeout(() => process.stderr.write('truncated-中文摘要', () => process.exit(23)), 50);`,
    `    } else if (msg.params?.name === 'overseer_wait') {`,
    `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { ok: true, data: 'margin-ok' } } }) + '\\n');`,
    `    }`,
    `  }`,
    `});`,
  ].join('\n');

  // 1. 逐字节中文/Emoji 解码 + hasSentToolCall() + timeoutSec 撞车 Fail-Fast + RPC 超时 + 无换行尾帧退出前成功接收
  {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = createStdioJsonRpcClient(child, { defaultTimeoutMs: 5_000 });
    try {
      assert.equal(rpc.hasSentToolCall(), false);
      rpc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      const initResp = (await rpc.waitResponse(1)) as { readonly result: { readonly text: string } };
      assert.equal(initResp.result.text, '你好世界🚀协作✅');
      assert.equal(rpc.hasSentToolCall(), false);

      // 外层 timeoutMs <= timeoutSec * 1000 或低于默认 10s 余量均立即 Fail-Fast，且不得污染 hasSentToolCall
      await assert.rejects(
        () => rpc.callToolRaw(2, 'overseer_wait', { timeoutSec: 30 }, 30_000),
        RangeError,
      );
      await assert.rejects(
        () => rpc.callToolRaw(2, 'overseer_wait', { timeoutSec: 30 }, 35_000),
        RangeError,
      );
      await assert.rejects(
        () => rpc.callTool(2, 'overseer_submit_wait', { timeoutSec: 30 }, 35_000),
        RangeError,
      );
      assert.equal(rpc.hasSentToolCall(), false);

      // 未响应 RPC 超时抛 TestTimeoutError(kind='rpc')
      await assert.rejects(
        () => rpc.waitResponse(999, 60),
        (err: unknown) => err instanceof TestTimeoutError && err.kind === 'rpc',
      );

      // 原始 send('tools/call') 同样必须将 hasSentToolCall() 置为 true（Gate 0 / Gate 5 走该入口）
      rpc.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'overseer_wait', arguments: { timeoutSec: 1 } },
      });
      assert.equal(rpc.hasSentToolCall(), true);
      const rawSendResp = (await rpc.waitResponse(4, 5_000)) as {
        readonly result?: { readonly structuredContent?: { readonly data?: string } };
      };
      assert.equal(rawSendResp.result?.structuredContent?.data, 'margin-ok');

      // 满足最低 10s 余量（timeoutSec: 30 -> 40_000ms）正常放行并置 hasSentToolCall=true
      const marginRes = await rpc.callTool(2, 'overseer_wait', { timeoutSec: 30 }, 40_000);
      assert.equal(marginRes.structuredContent.ok, true);
      assert.equal(marginRes.structuredContent.data, 'margin-ok');
      assert.equal(rpc.hasSentToolCall(), true);

      // 无尾部换行输出后立即退出：不得在 exit 抢跑拒绝，tail 尾帧必须在 stdout end 刷新后正常 resolve
      const toolRes = await rpc.callTool(3, 'tail_and_exit', {});
      assert.equal(rpc.hasSentToolCall(), true);
      assert.equal(toolRes.structuredContent.ok, true);
      assert.equal(toolRes.structuredContent.data, '尾帧🎯');
    } finally {
      await rpc.close();
    }
  }

  // 2. 异常提前退出且无回包：在 stdout end + close 后拒绝未决 waiter 并附带 stderr 摘要
  {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = createStdioJsonRpcClient(child, { defaultTimeoutMs: 5_000 });
    try {
      await assert.rejects(
        () => rpc.callToolRaw(10, 'crash_no_reply', {}),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('exitCode=17') &&
          err.message.includes('boom-中文摘要'),
      );
      assert.equal(rpc.hasSentToolCall(), true);
    } finally {
      await rpc.close();
    }
  }

  // 3. 截断/非法 JSON 尾帧先触发 stdout end、50ms 后才写 stderr 并退出：须等双事件收敛后连同 stderr 摘要拒绝
  {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = createStdioJsonRpcClient(child, { defaultTimeoutMs: 5_000 });
    try {
      await assert.rejects(
        () => rpc.callToolRaw(11, 'truncated_tail_then_exit', {}),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('exitCode=23') &&
          err.message.includes('stdout 行解析失败') &&
          err.message.includes('truncated-中文摘要') &&
          err.cause instanceof SyntaxError,
      );
    } finally {
      await rpc.close();
    }
  }

  // 4. headroomMs 必须严格为正有限数：0 拒绝，1 放行且自动超时严格大于 timeoutSec * 1000（覆盖 callTool 与 callToolRaw）
  {
    const child0 = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      assert.throws(() => createStdioJsonRpcClient(child0, { headroomMs: 0 }), RangeError);
      assert.throws(() => createStdioJsonRpcClient(child0, { headroomMs: -1 }), RangeError);
    } finally {
      await killAndWaitChild(child0, { timeoutMs: 4_000 });
    }

    const child1 = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc1 = createStdioJsonRpcClient(child1, { defaultTimeoutMs: 1_000, headroomMs: 1 });
    try {
      await assert.rejects(
        () => rpc1.callToolRaw(20, 'overseer_wait', { timeoutSec: 30 }, 30_000),
        RangeError,
      );
      const rawOk = await rpc1.callToolRaw(21, 'overseer_wait', { timeoutSec: 30 });
      assert.equal((rawOk['result'] as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
      const callOk = await rpc1.callTool(22, 'overseer_wait', { timeoutSec: 30 });
      assert.equal(callOk.structuredContent.ok, true);
    } finally {
      await rpc1.close();
    }
  }
});
