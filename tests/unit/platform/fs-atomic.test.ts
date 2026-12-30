// tests/unit/platform/fs-atomic.test.ts — 分层原子写入原语（fs-atomic.ts）与 lock.ts 写中途失败清理回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  renameSyncWithWinRetry,
  renameWithWinRetry,
  writeFileAtomicAsync,
  writeFileAtomicSync,
} from '@ovsr/platform';
import { writeJsonAtomic } from '../../../packages/sidecar/src/lock.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('renameSyncWithWinRetry：win32 有限线性退避重试、非 win32 不重试、非可重试错立即抛、目标目录快速失败', () => {
  const root = makeTempDir('ovsr-fs-atomic-sync-rename-');
  try {
    // 1. win32 对 EBUSY/EPERM/EACCES 有限重试后成功
    for (const code of ['EBUSY', 'EPERM', 'EACCES'] as const) {
      let calls = 0;
      renameSyncWithWinRetry('src', 'dst', {
        platform: 'win32',
        maxRetries: 3,
        baseDelayMs: 1,
        renameFn: () => {
          calls += 1;
          if (calls < 3) throw makeErrno(code, `transient ${code}`);
        },
      });
      assert.equal(calls, 3, `win32 应对 ${code} 有限重试后成功`);
    }

    // 2. win32 超出 maxRetries 抛出原错
    let cappedCalls = 0;
    assert.throws(
      () =>
        renameSyncWithWinRetry('src', 'dst', {
          platform: 'win32',
          maxRetries: 2,
          baseDelayMs: 1,
          renameFn: () => {
            cappedCalls += 1;
            throw makeErrno('EBUSY', 'still locked');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EBUSY',
    );
    assert.equal(cappedCalls, 3);

    // 3. linux 不重试
    let linuxCalls = 0;
    assert.throws(
      () =>
        renameSyncWithWinRetry('src', 'dst', {
          platform: 'linux',
          maxRetries: 4,
          baseDelayMs: 1,
          renameFn: () => {
            linuxCalls += 1;
            throw makeErrno('EBUSY', 'linux busy');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EBUSY',
    );
    assert.equal(linuxCalls, 1);

    // 4. 非可重试错立即失败
    let nonRetryCalls = 0;
    assert.throws(
      () =>
        renameSyncWithWinRetry('src', 'dst', {
          platform: 'win32',
          maxRetries: 4,
          baseDelayMs: 1,
          renameFn: () => {
            nonRetryCalls += 1;
            throw makeErrno('ENOENT', 'missing');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT',
    );
    assert.equal(nonRetryCalls, 1);

    // 5. rejectTargetDirectory：目标已为目录时立即 EISDIR 快速失败（零 rename 调用）
    const existingDir = path.join(root, 'existing-dir');
    fs.mkdirSync(existingDir, { recursive: true });
    let dirRenameCalls = 0;
    assert.throws(
      () =>
        renameSyncWithWinRetry('src', existingDir, {
          platform: 'win32',
          maxRetries: 5,
          baseDelayMs: 10,
          rejectTargetDirectory: true,
          renameFn: () => {
            dirRenameCalls += 1;
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EISDIR',
    );
    assert.equal(dirRenameCalls, 0);

    // 6. rejectTargetDirectory：TOCTOU 并发变成目录后抛 EPERM 时绝不空转重试
    const raceDir = path.join(root, 'race-dir');
    let raceCalls = 0;
    assert.throws(
      () =>
        renameSyncWithWinRetry('src', raceDir, {
          platform: 'win32',
          maxRetries: 5,
          baseDelayMs: 10,
          rejectTargetDirectory: true,
          renameFn: () => {
            raceCalls += 1;
            fs.mkdirSync(raceDir, { recursive: true });
            throw makeErrno('EPERM', 'target became directory');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EPERM',
    );
    assert.equal(raceCalls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeFileAtomicSync 与 lock.ts#writeJsonAtomic：目标目录快速失败、写 .tmp 中途抛错必清残余且不遮蔽主错误', () => {
  const root = makeTempDir('ovsr-fs-atomic-sync-write-');
  const targetDir = path.join(root, 'dir-target');
  const filePath = path.join(root, 'nested', 'data.json');
  const lockPath = path.join(root, 'lock-dir', 'sidecar.lock');
  fs.mkdirSync(targetDir, { recursive: true });
  try {
    // 1. 目标已为目录 -> EISDIR 快速失败且不产生任何 .tmp
    assert.throws(
      () => writeFileAtomicSync(targetDir, 'hello', { platform: 'win32', maxRetries: 5, baseDelayMs: 20 }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EISDIR',
    );
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);

    // 2. 正常写入文本与二进制
    writeFileAtomicSync(filePath, '你好世界', { encoding: 'utf8' });
    assert.equal(fs.readFileSync(filePath, 'utf8'), '你好世界');
    const binPath = path.join(root, 'nested', 'raw.bin');
    const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff]);
    writeFileAtomicSync(binPath, payload);
    assert.deepEqual(fs.readFileSync(binPath), payload);

    // 3. writeFileAtomicSync 写 .tmp 中途抛 ENOSPC -> 清理残余 .tmp 并保留主错误 ENOSPC
    const origWriteFileSync = fs.writeFileSync;
    const partialTarget = path.join(root, 'partial', 'out.txt');
    let sawTmp = '';
    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (typeof p === 'string' && p.startsWith(`${partialTarget}.`) && p.endsWith('.tmp')) {
        sawTmp = p;
        origWriteFileSync(p, 'partial-bytes');
        throw makeErrno('ENOSPC', 'simulated disk full');
      }
      return origWriteFileSync(p, data, opts);
    }) as typeof fs.writeFileSync;
    try {
      assert.throws(
        () => writeFileAtomicSync(partialTarget, 'full-content'),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOSPC',
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.ok(sawTmp.length > 0, '必须实际触发 .tmp 写入');
    assert.equal(fs.existsSync(sawTmp), false, '写 .tmp 中途失败必须清理残余');
    assert.equal(fs.existsSync(partialTarget), false);
    assert.deepEqual(fs.readdirSync(path.dirname(partialTarget)), []);

    // 4. lock.ts#writeJsonAtomic 写 .tmp 中途抛错必清残余且不遮蔽主错误
    let sawLockTmp = '';
    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (typeof p === 'string' && p.startsWith(`${lockPath}.`) && p.endsWith('.tmp')) {
        sawLockTmp = p;
        origWriteFileSync(p, '{"pid":');
        throw makeErrno('ENOSPC', 'lock tmp disk full');
      }
      return origWriteFileSync(p, data, opts);
    }) as typeof fs.writeFileSync;
    try {
      assert.throws(
        () =>
          writeJsonAtomic(lockPath, {
            pid: 123,
            instanceId: 'sc-test',
            createdAt: new Date().toISOString(),
          }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOSPC',
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.ok(sawLockTmp.length > 0, 'lock.ts 必须实际触发 .tmp 写入');
    assert.equal(fs.existsSync(sawLockTmp), false, 'lock.ts 写 .tmp 中途抛错必须清理残余');
    assert.equal(fs.existsSync(lockPath), false);
    assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), []);

    // 5. rename 失败（win32 有限重试后仍失败）必清 .tmp 且保留主错误
    const origRenameSync = fs.renameSync;
    let renameAttempts = 0;
    const renameFailTarget = path.join(root, 'rename-fail', 'cfg.json');
    fs.renameSync = ((oldP: fs.PathLike, newP: fs.PathLike) => {
      if (String(newP) === renameFailTarget) {
        renameAttempts += 1;
        throw makeErrno('EBUSY', 'persistent lock');
      }
      return origRenameSync(oldP, newP);
    }) as typeof fs.renameSync;
    try {
      assert.throws(
        () => writeFileAtomicSync(renameFailTarget, '{}', { platform: 'win32', maxRetries: 2, baseDelayMs: 1 }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'EBUSY',
      );
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renameAttempts, 3);
    assert.deepEqual(fs.readdirSync(path.dirname(renameFailTarget)), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renameWithWinRetry 与 writeFileAtomicAsync：纯异步重试（零阻塞事件循环）、目标目录快速失败与 .tmp 必清', async () => {
  const root = makeTempDir('ovsr-fs-atomic-async-');
  try {
    // 1. win32 异步重试期间事件循环定时器正常触发（证明零 Atomics.wait 阻塞）
    let calls = 0;
    let timerTicks = 0;
    const tickTimer = setInterval(() => {
      timerTicks += 1;
    }, 5);
    try {
      await renameWithWinRetry('src', 'dst', {
        platform: 'win32',
        maxRetries: 3,
        baseDelayMs: 12,
        renameFn: async () => {
          calls += 1;
          if (calls < 3) throw makeErrno('EACCES', 'transient access');
        },
      });
    } finally {
      clearInterval(tickTimer);
    }
    assert.equal(calls, 3);
    assert.ok(timerTicks >= 1, '异步退避期间事件循环必须保持响应（零 Atomics.wait）');

    // 2. linux 异步不重试
    let linuxCalls = 0;
    await assert.rejects(
      () =>
        renameWithWinRetry('src', 'dst', {
          platform: 'linux',
          maxRetries: 4,
          baseDelayMs: 5,
          renameFn: async () => {
            linuxCalls += 1;
            throw makeErrno('EBUSY', 'linux busy');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EBUSY',
    );
    assert.equal(linuxCalls, 1);

    // 3. 目标目录快速失败（预存在 + TOCTOU）
    const existingDir = path.join(root, 'existing-dir');
    fs.mkdirSync(existingDir, { recursive: true });
    let dirRenameCalls = 0;
    await assert.rejects(
      () =>
        renameWithWinRetry('src', existingDir, {
          platform: 'win32',
          maxRetries: 5,
          baseDelayMs: 10,
          rejectTargetDirectory: true,
          renameFn: async () => {
            dirRenameCalls += 1;
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EISDIR',
    );
    assert.equal(dirRenameCalls, 0);

    const raceDir = path.join(root, 'race-dir');
    let raceCalls = 0;
    await assert.rejects(
      () =>
        renameWithWinRetry('src', raceDir, {
          platform: 'win32',
          maxRetries: 5,
          baseDelayMs: 10,
          rejectTargetDirectory: true,
          renameFn: async () => {
            raceCalls += 1;
            fs.mkdirSync(raceDir, { recursive: true });
            throw makeErrno('EPERM', 'became directory');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EPERM',
    );
    assert.equal(raceCalls, 1);

    // 4. writeFileAtomicAsync 正常写文本与二进制，且目标为目录时不落 .tmp
    await assert.rejects(
      () => writeFileAtomicAsync(existingDir, 'nope', { platform: 'win32', maxRetries: 5, baseDelayMs: 10 }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EISDIR',
    );
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);

    const outTxt = path.join(root, 'async-sub', 'report.md');
    await writeFileAtomicAsync(outTxt, '异步报告正文', { encoding: 'utf8' });
    assert.equal(fs.readFileSync(outTxt, 'utf8'), '异步报告正文');
    const outBin = path.join(root, 'async-sub', 'img.bin');
    const raw = Buffer.from([1, 2, 3, 250]);
    await writeFileAtomicAsync(outBin, raw);
    assert.deepEqual(fs.readFileSync(outBin), raw);

    // 5. writeFileAtomicAsync 写 .tmp 中途失败必清残余且保留主错误
    const origWriteFile = fsp.writeFile;
    const partialAsync = path.join(root, 'async-partial', 'report.md');
    let sawAsyncTmp = '';
    fsp.writeFile = (async (p: fs.PathLike, data: unknown, opts?: unknown) => {
      if (typeof p === 'string' && p.startsWith(`${partialAsync}.`) && p.endsWith('.tmp')) {
        sawAsyncTmp = p;
        await origWriteFile(p, 'partial-async');
        throw makeErrno('ENOSPC', 'async disk full');
      }
      return origWriteFile(p as never, data as never, opts as never);
    }) as typeof fsp.writeFile;
    try {
      await assert.rejects(
        () => writeFileAtomicAsync(partialAsync, 'complete-async'),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOSPC',
      );
    } finally {
      fsp.writeFile = origWriteFile;
    }
    assert.ok(sawAsyncTmp.length > 0);
    assert.equal(fs.existsSync(sawAsyncTmp), false);
    assert.deepEqual(fs.readdirSync(path.dirname(partialAsync)), []);

    // 6. writeFileAtomicAsync rename 遇 win32 短暂 EBUSY 后成功，无残余 .tmp
    const origRename = fsp.rename;
    const retryTarget = path.join(root, 'async-retry', 'report.md');
    let retryHits = 0;
    fsp.rename = (async (oldP: fs.PathLike, newP: fs.PathLike) => {
      if (String(newP) === retryTarget) {
        retryHits += 1;
        if (retryHits < 2) throw makeErrno('EBUSY', 'transient async lock');
      }
      return origRename(oldP, newP);
    }) as typeof fsp.rename;
    try {
      await writeFileAtomicAsync(retryTarget, 'retried-ok', {
        platform: 'win32',
        maxRetries: 3,
        baseDelayMs: 5,
      });
    } finally {
      fsp.rename = origRename;
    }
    assert.equal(retryHits, 2);
    assert.equal(fs.readFileSync(retryTarget, 'utf8'), 'retried-ok');
    assert.deepEqual(fs.readdirSync(path.dirname(retryTarget)), ['report.md']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
