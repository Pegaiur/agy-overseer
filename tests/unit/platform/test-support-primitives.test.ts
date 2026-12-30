// tests/unit/platform/test-support-primitives.test.ts — tests/support/test-fs.ts 与 test-wait.ts 纯离线无子进程自证单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeRealTempDir, rmTempDirSafe } from '../../support/test-fs.ts';
import {
  TestTimeoutError,
  createUtf8LineSplitter,
  waitUntil,
  waitUntilValue,
} from '../../support/test-wait.ts';

function makeFsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('makeRealTempDir 创建真实规范化目录，rmTempDirSafe 正常删净且 ENOENT 幂等成功', async () => {
  const dir = makeRealTempDir('ovsr-support-fs-');
  assert.equal(fs.existsSync(dir), true);
  assert.equal(dir, fs.realpathSync.native(dir));

  fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello', 'utf8');
  await rmTempDirSafe(dir);
  assert.equal(fs.existsSync(dir), false);

  // 对已不存在目录再次删除幂等成功
  await rmTempDirSafe(dir);
});

test('rmTempDirSafe 仅对 EBUSY/EPERM/ENOTEMPTY/EACCES 重试，非可重试错即抛，超期必抛 cleanup 超时并附 cause', async () => {
  // 1. 依次模拟全部 4 种可重试错误后成功
  const retryCodes = ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'] as const;
  let attempts = 0;
  await rmTempDirSafe('fake-dir', {
    timeoutMs: 1_000,
    intervalMs: 5,
    rmFn() {
      const code = retryCodes[attempts];
      attempts += 1;
      if (code) throw makeFsError(code, `transient ${code}`);
    },
  });
  assert.equal(attempts, retryCodes.length + 1);

  // 2. 非可重试错误不重试立即原样抛出
  let nonRetryAttempts = 0;
  await assert.rejects(
    () =>
      rmTempDirSafe('fake-dir', {
        timeoutMs: 500,
        intervalMs: 5,
        rmFn() {
          nonRetryAttempts += 1;
          throw makeFsError('EINVAL', 'invalid argument');
        },
      }),
    (err: unknown) => (err as NodeJS.ErrnoException).code === 'EINVAL',
  );
  assert.equal(nonRetryAttempts, 1);

  // 3. 持续 EBUSY 超期后必抛 TestTimeoutError(kind='cleanup') 且保留原 cause
  const rootCause = makeFsError('EBUSY', 'locked by sqlite');
  await assert.rejects(
    () =>
      rmTempDirSafe('locked-dir', {
        timeoutMs: 60,
        intervalMs: 10,
        rmFn() {
          throw rootCause;
        },
      }),
    (err: unknown) =>
      err instanceof TestTimeoutError &&
      err.kind === 'cleanup' &&
      err.timeoutMs === 60 &&
      err.cause === rootCause,
  );

  // 4. 短预算 + 大间隔（timeoutMs=20, intervalMs=60）：届满唤醒后严禁再执行超期重试导致假绿
  let shortAttempts = 0;
  const shortCause = makeFsError('EBUSY', 'still locked past deadline');
  await assert.rejects(
    () =>
      rmTempDirSafe('short-budget-dir', {
        timeoutMs: 20,
        intervalMs: 60,
        rmFn() {
          shortAttempts += 1;
          if (shortAttempts === 1) throw shortCause;
          // 若在超期后被错误重试，此次静默成功会触发假绿断言失败
        },
      }),
    (err: unknown) =>
      err instanceof TestTimeoutError &&
      err.kind === 'cleanup' &&
      err.timeoutMs === 20 &&
      err.cause === shortCause,
  );
  assert.equal(shortAttempts, 1, '短预算大间隔届满后严禁再执行超期重试');

  await assert.rejects(() => rmTempDirSafe('dir', { timeoutMs: Number.NaN }), RangeError);
  await assert.rejects(() => rmTempDirSafe('dir', { timeoutMs: -1 }), RangeError);
});

test('waitUntil / waitUntilValue 支持同步异步条件、保留 0/空串/false 非 nullish 值且超时必抛 TestTimeoutError', async () => {
  // 1. 异步条件在多次轮询后成立
  let count = 0;
  await waitUntil(
    async () => {
      count += 1;
      return count >= 3;
    },
    { timeoutMs: 500, intervalMs: 5, label: 'count>=3' },
  );
  assert.equal(count, 3);

  // 2. waitUntilValue 保留合法假值 0 / '' / false
  for (const falsyValid of [0, '', false] as const) {
    const got = await waitUntilValue(() => falsyValid, {
      timeoutMs: 200,
      label: `falsy-${String(falsyValid)}`,
    });
    assert.equal(got, falsyValid);
  }

  // 3. 默认超时抛出 kind='business'
  await assert.rejects(
    () => waitUntil(() => false, { timeoutMs: 40, intervalMs: 5, label: 'never-true' }),
    (err: unknown) =>
      err instanceof TestTimeoutError &&
      err.kind === 'business' &&
      err.timeoutMs === 40 &&
      err.label === 'never-true',
  );

  // 4. 支持显式指定 kind='rpc' / 'cleanup'
  await assert.rejects(
    () => waitUntilValue(() => null, { timeoutMs: 30, intervalMs: 5, kind: 'rpc', label: 'rpc-null' }),
    (err: unknown) =>
      err instanceof TestTimeoutError && err.kind === 'rpc' && err.label === 'rpc-null',
  );

  await assert.rejects(() => waitUntil(() => false, { timeoutMs: -5 }), RangeError);
  await assert.rejects(() => waitUntil(() => false, { timeoutMs: Number.POSITIVE_INFINITY }), RangeError);
});

test('waitUntil / waitUntilValue 对慢返回与永不结算的异步 predicate 严格按期限失败，预算内成立正常通过', async () => {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // 1. 预算内异步返回 true 正常通过
  await waitUntil(
    async () => {
      await sleep(15);
      return true;
    },
    { timeoutMs: 250, label: 'in-budget-async' },
  );

  // 2. 预算 50ms、条件 200ms 后才返回 true：必抛 TestTimeoutError，绝不超期假绿
  const slowStart = Date.now();
  await assert.rejects(
    () =>
      waitUntil(
        async () => {
          await sleep(200);
          return true;
        },
        { timeoutMs: 50, label: 'late-true' },
      ),
    (err: unknown) =>
      err instanceof TestTimeoutError &&
      err.kind === 'business' &&
      err.timeoutMs === 50 &&
      err.label === 'late-true',
  );
  assert.ok(Date.now() - slowStart < 180, '慢 predicate 超期后须立即按预算失败，不得等待其 200ms 完成');

  // 3. 永不结算的 predicate：按预算抛出指定 kind='rpc' 超时，绝不无限挂起
  await assert.rejects(
    () => waitUntilValue(() => new Promise<string>(() => {}), { timeoutMs: 50, kind: 'rpc', label: 'never-settles' }),
    (err: unknown) =>
      err instanceof TestTimeoutError &&
      err.kind === 'rpc' &&
      err.timeoutMs === 50 &&
      err.label === 'never-settles',
  );

  // 4. 超期放弃后的滞后 reject 不得引发 UnhandledPromiseRejection
  await assert.rejects(
    () =>
      waitUntil(
        async () => {
          await sleep(120);
          throw new Error('late-rejection');
        },
        { timeoutMs: 40, label: 'late-reject' },
      ),
    (err: unknown) => err instanceof TestTimeoutError && err.kind === 'business',
  );
  await sleep(140);
});

test('createUtf8LineSplitter 按 1 字节切分 3 字节中文与 4 字节 Emoji 零 \\uFFFD，支持 CRLF 与 end() 尾帧刷新', () => {
  const lines: string[] = [];
  const splitter = createUtf8LineSplitter((line) => lines.push(line));
  const payload = '你好世界🚀第一行\r\n第二行协作🧪🎉无乱码\n尾帧无换行✅中文';
  const raw = Buffer.from(payload, 'utf8');

  // 逐 1 字节喂入，覆盖全部多字节边界切割
  for (let i = 0; i < raw.length; i += 1) {
    splitter.push(raw.subarray(i, i + 1));
  }
  assert.deepEqual(lines, ['你好世界🚀第一行', '第二行协作🧪🎉无乱码']);

  splitter.end();
  assert.deepEqual(lines, ['你好世界🚀第一行', '第二行协作🧪🎉无乱码', '尾帧无换行✅中文']);
  assert.equal(
    lines.some((l) => l.includes('\uFFFD')),
    false,
    '逐字节切分多字节 UTF-8 严禁产生替换字符 \\uFFFD',
  );

  // end() 幂等且后续 push() 被忽略
  splitter.push(Buffer.from('ignored\n', 'utf8'));
  splitter.end();
  assert.equal(lines.length, 3);
});
