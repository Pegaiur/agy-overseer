// tests/unit/scripts/p1-fs-swap.test.ts — P1-12 Windows 锁重试与回滚失败备份路径披露回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  renameSyncWithWinRetry,
  replaceDirectoryAtomically,
  replaceDirectoryPairAtomically,
  runWithStagedDirCleanup,
} from '../../../scripts/fs-swap.ts';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P1-12：renameSyncWithWinRetry 对 EBUSY 有界重试后成功', () => {
  let calls = 0;
  renameSyncWithWinRetry(
    'a',
    'b',
    () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
    },
    { maxRetries: 4, baseDelayMs: 1 },
  );
  assert.equal(calls, 3);
});

test('P1-12：replaceDirectoryAtomically 回滚失败时在错误中显式暴露备份目录路径', () => {
  const root = mkTempDir('ovsr-p1-swap-');
  const target = path.join(root, 'target');
  const staged = path.join(root, 'staged');
  const backup = path.join(root, 'backup-old');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(target, 'v.txt'), 'old');
  fs.writeFileSync(path.join(staged, 'v.txt'), 'new');

  try {
    assert.throws(
      () =>
        replaceDirectoryAtomically(target, staged, {
          backupDir: backup,
          maxRetries: 0,
          baseDelayMs: 0,
          renameFn: (oldPath, newPath) => {
            if (oldPath === staged || oldPath === backup) {
              const err = new Error('locked') as NodeJS.ErrnoException;
              err.code = 'EPERM';
              throw err;
            }
            fs.renameSync(oldPath, newPath);
          },
        }),
      (err: unknown) => err instanceof Error && err.message.includes(backup),
    );
    assert.equal(fs.existsSync(backup), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-12：replaceDirectoryPairAtomically 在 second 失败且还原 first 新目录失败时仍披露留存备份 old1', () => {
  const root = mkTempDir('ovsr-p1-swap-pair-');
  const t1 = path.join(root, 'plugin');
  const s1 = path.join(root, 'plugin-new');
  const t2 = path.join(root, 'data');
  const s2 = path.join(root, 'data-new');
  for (const d of [t1, s1, t2, s2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(t1, 'v.txt'), 'old-1');
  fs.writeFileSync(path.join(s1, 'v.txt'), 'new-1');
  fs.writeFileSync(path.join(t2, 'v.txt'), 'old-2');
  fs.writeFileSync(path.join(s2, 'v.txt'), 'new-2');

  let capturedOld1 = '';
  try {
    let caught: Error | null = null;
    try {
      replaceDirectoryPairAtomically(
        { targetDir: t1, stagedNewDir: s1 },
        { targetDir: t2, stagedNewDir: s2 },
        (oldPath, newPath) => {
          if (oldPath === t1 && path.basename(newPath).startsWith('.rehearsal-old-plugin-')) {
            capturedOld1 = newPath;
          }
          // 模拟 second 换入失败，且回滚 t1 -> s1 时遇 Windows EBUSY
          if ((oldPath === t2 && path.basename(newPath).startsWith('.rehearsal-old-data-')) || (oldPath === t1 && newPath === s1)) {
            const err = new Error('EBUSY: locked') as NodeJS.ErrnoException;
            err.code = 'EBUSY';
            throw err;
          }
          fs.renameSync(oldPath, newPath);
        },
        { maxRetries: 0, baseDelayMs: 0 },
      );
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    }
    assert.ok(caught, '必须抛出回滚异常');
    assert.ok(capturedOld1.length > 0 && fs.existsSync(capturedOld1), 'old1 备份仍留存于磁盘');
    assert.ok(caught.message.includes(capturedOld1), `错误消息必须披露留存备份 ${capturedOld1}，实际：${caught.message}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-12：replaceDirectoryAtomically 目标在换入失败前被重新占用时不覆盖目标且披露留存备份路径', () => {
  const root = mkTempDir('ovsr-p1-swap-reocc-');
  const target = path.join(root, 'target');
  const staged = path.join(root, 'staged');
  const backup = path.join(root, 'backup-old');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(target, 'v.txt'), 'old');
  fs.writeFileSync(path.join(staged, 'v.txt'), 'new');

  try {
    assert.throws(
      () =>
        replaceDirectoryAtomically(target, staged, {
          backupDir: backup,
          maxRetries: 0,
          baseDelayMs: 0,
          renameFn: (oldPath, newPath) => {
            if (oldPath === staged) {
              // 模拟另一构建重新创建并占用目标目录，同时换入失败
              fs.mkdirSync(target, { recursive: true });
              fs.writeFileSync(path.join(target, 'v.txt'), 'other-build');
              const err = new Error('EPERM: occupied') as NodeJS.ErrnoException;
              err.code = 'EPERM';
              throw err;
            }
            fs.renameSync(oldPath, newPath);
          },
        }),
      (err: unknown) => err instanceof Error && err.message.includes(backup),
    );
    assert.equal(fs.readFileSync(path.join(target, 'v.txt'), 'utf8'), 'other-build', '严禁覆盖重新出现的目标目录');
    assert.equal(fs.readFileSync(path.join(backup, 'v.txt'), 'utf8'), 'old', '旧备份必须完好留存');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-12：runWithStagedDirCleanup 在换入/回滚失败且暂存清理再抛错时保留备份路径并附加清理诊断', () => {
  const root = mkTempDir('ovsr-p1-swap-finally-');
  const target = path.join(root, 'target');
  const staged = path.join(root, 'staged');
  const backup = path.join(root, 'backup-old');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(target, 'v.txt'), 'old');
  fs.writeFileSync(path.join(staged, 'v.txt'), 'new');

  try {
    let caught: Error | null = null;
    try {
      runWithStagedDirCleanup(
        [staged],
        () => {
          replaceDirectoryAtomically(target, staged, {
            backupDir: backup,
            maxRetries: 0,
            baseDelayMs: 0,
            renameFn: (oldPath, newPath) => {
              if (oldPath === staged || oldPath === backup) {
                const err = new Error('EBUSY: swap locked') as NodeJS.ErrnoException;
                err.code = 'EBUSY';
                throw err;
              }
              fs.renameSync(oldPath, newPath);
            },
          });
        },
        () => {
          const err = new Error('EBUSY: cleanup locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        },
      );
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    }
    assert.ok(caught, '必须抛出组合异常');
    assert.ok(caught.message.includes(backup), `必须保留备份路径 ${backup}，实际：${caught.message}`);
    assert.ok(caught.message.includes('暂存目录清理失败'), `必须附带清理失败诊断，实际：${caught.message}`);
    assert.ok(caught.message.includes('EBUSY: cleanup locked'), `必须保留清理失败细节，实际：${caught.message}`);
    assert.ok(caught.cause instanceof Error && caught.cause.message.includes(backup), 'cause 必须保留原始回滚异常');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 3：fs-swap 薄委托 @ovsr/platform 且无局部 SLEEP_SAB/Atomics.wait，换入失败可无损回滚原目录', () => {
  const fsSwapSource = fs.readFileSync(path.resolve('scripts', 'fs-swap.ts'), 'utf8');
  assert.equal(fsSwapSource.includes('SLEEP_SAB'), false, 'scripts/fs-swap.ts 必须移除局部 SLEEP_SAB');
  assert.equal(fsSwapSource.includes('Atomics.wait'), false, 'scripts/fs-swap.ts 必须薄委托 @ovsr/platform');

  const root = mkTempDir('ovsr-fs-swap-rollback-ok-');
  const target = path.join(root, 'target');
  const staged = path.join(root, 'staged');
  const backup = path.join(root, 'backup-old');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(target, 'v.txt'), 'old-content', 'utf8');
  fs.writeFileSync(path.join(staged, 'v.txt'), 'new-content', 'utf8');

  try {
    assert.throws(
      () =>
        replaceDirectoryAtomically(target, staged, {
          backupDir: backup,
          maxRetries: 0,
          baseDelayMs: 0,
          renameFn: (oldPath, newPath) => {
            if (oldPath === staged) {
              const err = new Error('swap failed') as NodeJS.ErrnoException;
              err.code = 'EIO';
              throw err;
            }
            fs.renameSync(oldPath, newPath);
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EIO',
    );
    assert.equal(fs.readFileSync(path.join(target, 'v.txt'), 'utf8'), 'old-content');
    assert.equal(fs.existsSync(backup), false, '成功回滚后备份目录不应留存');
    assert.equal(fs.readFileSync(path.join(staged, 'v.txt'), 'utf8'), 'new-content');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
