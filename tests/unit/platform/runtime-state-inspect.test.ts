// tests/unit/platform/runtime-state-inspect.test.ts — 运行态 6 态诊断、readRuntimeState/doctor 分流与 OS 内核互斥原语单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import {
  createRuntimeLayout,
  inspectRuntimeState,
  readRuntimeState,
  realpathSafe,
  resolveSidecarKernelMutexPath,
  tryAcquireSidecarKernelMutex,
  type RuntimeStateFsLike,
} from '@ovsr/platform';
import {
  inspectRuntimeState as inspectFromIpc,
  readRuntimeState as readFromIpc,
} from '@ovsr/platform/ipc';
import { runDoctor } from '@ovsr/platform/doctor';

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeErrno(code: string | undefined, message: string): Error {
  const err = new Error(message) as NodeJS.ErrnoException;
  if (code !== undefined) err.code = code;
  return err;
}

function makeFsThrowing(err: unknown): RuntimeStateFsLike {
  return {
    readFileSync() {
      throw err;
    },
  };
}

function makeFsReturning(text: string): RuntimeStateFsLike {
  return {
    readFileSync() {
      return text;
    },
  };
}

function validRuntimePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: '127.0.0.1',
    port: 43210,
    pid: 12345,
    instanceId: 'inst-1',
    ipcMajor: IPC_MAJOR,
    profile: 'next',
    version: '5.6.0',
    startedAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

test('ipc 子路径与主入口重导出同一单源 inspectRuntimeState / readRuntimeState', () => {
  assert.equal(inspectFromIpc, inspectRuntimeState);
  assert.equal(readFromIpc, readRuntimeState);
});

test('inspectRuntimeState 全覆盖 6 态且 readRuntimeState 严格按契约返回或 Fail-Closed', () => {
  const target = 'sidecar-runtime.json';

  // 1. absent（ENOENT）
  assert.deepEqual(
    inspectRuntimeState(target, makeFsThrowing(makeErrno('ENOENT', 'no such file'))),
    { status: 'absent' },
  );
  assert.equal(
    readRuntimeState(target, makeFsThrowing(makeErrno('ENOENT', 'no such file'))),
    null,
  );

  // 2. unreadable（EPERM / EACCES）
  for (const code of ['EPERM', 'EACCES'] as const) {
    const res = inspectRuntimeState(target, makeFsThrowing(makeErrno(code, `denied ${code}`)));
    assert.equal(res.status, 'unreadable');
    assert.equal(res.errorCode, code);
    assert.throws(
      () => readRuntimeState(target, makeFsThrowing(makeErrno(code, `denied ${code}`))),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
        err.details?.['errorCode'] === code,
    );
  }

  // 3. io_error（ENOTDIR / EIO / 无 code 异常）
  for (const [code, expectedCode] of [
    ['ENOTDIR', 'ENOTDIR'],
    ['EIO', 'EIO'],
    [undefined, null],
  ] as const) {
    const res = inspectRuntimeState(target, makeFsThrowing(makeErrno(code, 'io failure')));
    assert.equal(res.status, 'io_error');
    assert.equal(res.errorCode, expectedCode);
    assert.throws(
      () => readRuntimeState(target, makeFsThrowing(makeErrno(code, 'io failure'))),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
        err.details?.['errorCode'] === expectedCode,
    );
  }

  // 4. corrupt（坏 JSON / 非纯对象 / 缺或非数字 ipcMajor / 缺必需字段 / 非法 profile）
  const corruptSamples: readonly string[] = [
    '{not-json',
    'null',
    '[]',
    '"str"',
    JSON.stringify(validRuntimePayload({ ipcMajor: undefined })),
    JSON.stringify(validRuntimePayload({ ipcMajor: String(IPC_MAJOR) })),
    JSON.stringify(validRuntimePayload({ ipcMajor: null })),
    JSON.stringify(validRuntimePayload({ ipcMajor: true })),
    JSON.stringify(validRuntimePayload({ ipcMajor: { toString: 0 } })),
    JSON.stringify(validRuntimePayload({ ipcMajor: { toString: 0, valueOf: 0 } })),
    JSON.stringify(validRuntimePayload({ host: undefined })),
    JSON.stringify(validRuntimePayload({ port: 0 })),
    JSON.stringify(validRuntimePayload({ port: -1 })),
    JSON.stringify(validRuntimePayload({ port: 65536 })),
    JSON.stringify(validRuntimePayload({ port: 12.5 })),
    JSON.stringify(validRuntimePayload({ pid: '123' })),
    JSON.stringify(validRuntimePayload({ instanceId: '' })),
    JSON.stringify(validRuntimePayload({ profile: 'unknown-profile' })),
    JSON.stringify(validRuntimePayload({ version: undefined })),
    JSON.stringify(validRuntimePayload({ startedAt: undefined })),
  ];
  for (const sample of corruptSamples) {
    const res = inspectRuntimeState(target, makeFsReturning(sample));
    assert.equal(res.status, 'corrupt', `预期 corrupt，实际 ${res.status}（sample=${sample}）`);
    assert.throws(
      () => readRuntimeState(target, makeFsReturning(sample)),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
    );
  }

  // 5. incompatible（合法数字 ipcMajor 但不等于当前 IPC_MAJOR）
  for (const badMajor of [3, 5]) {
    const sample = JSON.stringify(validRuntimePayload({ ipcMajor: badMajor }));
    const res = inspectRuntimeState(target, makeFsReturning(sample));
    assert.equal(res.status, 'incompatible');
    assert.equal(res.expected, IPC_MAJOR);
    assert.equal(res.actual, badMajor);
    assert.throws(
      () => readRuntimeState(target, makeFsReturning(sample)),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.SIDECAR_PROTOCOL &&
        err.details?.['expected'] === IPC_MAJOR &&
        err.details?.['actual'] === badMajor,
    );
  }

  // 6. present（结构完整且合法）
  const expectedRuntime = validRuntimePayload();
  const presentRes = inspectRuntimeState(target, makeFsReturning(JSON.stringify(expectedRuntime)));
  assert.equal(presentRes.status, 'present');
  assert.deepEqual(presentRes.runtime, expectedRuntime);
  assert.deepEqual(
    readRuntimeState(target, makeFsReturning(JSON.stringify(expectedRuntime))),
    expectedRuntime,
  );
});

test('runDoctor 对磁盘 unreadable / io_error / corrupt / incompatible / profile 失配均报 fail 且 ok=false；离线仅报 warn', async (t) => {
  const dir = withTempDir('ovsr-doctor-states-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: dataDir,
  });

  try {
    // 1. absent -> skipped, ok=true
    const absentReport = await runDoctor({ layout });
    assert.equal(absentReport.ok, true);
    assert.equal(
      absentReport.checks.find((c) => c.name === 'sidecar-ipc')?.status,
      'skipped',
    );

    // 2. corrupt（坏 JSON / 不可字符串化 ipcMajor / 越界端口 65536）-> fail, ok=false
    for (const badPayload of [
      '{broken',
      JSON.stringify(validRuntimePayload({ ipcMajor: { toString: 0 } })),
      JSON.stringify(validRuntimePayload({ port: 65536 })),
    ]) {
      fs.writeFileSync(layout.runtimeStatePath, badPayload, 'utf8');
      const corruptReport = await runDoctor({ layout });
      assert.equal(corruptReport.ok, false, `预期 ${badPayload} 时 report.ok=false`);
      assert.equal(
        corruptReport.checks.find((c) => c.name === 'sidecar-ipc')?.status,
        'fail',
        `预期 ${badPayload} 时 sidecar-ipc=fail`,
      );
    }

    // 3. profile mismatch -> fail, ok=false
    fs.writeFileSync(
      layout.runtimeStatePath,
      JSON.stringify(validRuntimePayload({ profile: 'release' })),
      'utf8',
    );
    const mismatchReport = await runDoctor({ layout });
    assert.equal(mismatchReport.ok, false);
    assert.equal(
      mismatchReport.checks.find((c) => c.name === 'sidecar-ipc')?.status,
      'fail',
    );

    // 4. 真实目录触发 EISDIR（io_error）-> fail, ok=false
    fs.rmSync(layout.runtimeStatePath, { force: true });
    fs.mkdirSync(layout.runtimeStatePath, { recursive: true });
    const eisdirReport = await runDoctor({ layout });
    assert.equal(eisdirReport.ok, false);
    assert.equal(
      eisdirReport.checks.find((c) => c.name === 'sidecar-ipc')?.status,
      'fail',
    );
    fs.rmdirSync(layout.runtimeStatePath);

    // 5. 模拟 EPERM（unreadable）与 ENOTDIR（io_error）-> fail, ok=false
    const origReadFileSync = fs.readFileSync.bind(fs);
    for (const code of ['EPERM', 'ENOTDIR'] as const) {
      const mock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
        if (args[0] === layout.runtimeStatePath) {
          throw makeErrno(code, `simulated ${code}`);
        }
        return origReadFileSync(...args);
      });
      try {
        const report = await runDoctor({ layout });
        assert.equal(report.ok, false, `预期 ${code} 时 report.ok=false`);
        const check = report.checks.find((c) => c.name === 'sidecar-ipc');
        assert.equal(check?.status, 'fail', `预期 ${code} 时 sidecar-ipc=fail`);
        assert.ok(check?.detail.includes(code));
      } finally {
        mock.mock.restore();
      }
    }

    // 6. 合法运行态但端口离线 -> warn（不误判 fail），ok=true
    const probeSrv = http.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const addr = probeSrv.address();
    assert.ok(addr && typeof addr !== 'string');
    const closedPort = addr.port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    fs.writeFileSync(
      layout.runtimeStatePath,
      JSON.stringify(validRuntimePayload({ port: closedPort })),
      'utf8',
    );
    const offlineReport = await runDoctor({ layout });
    assert.equal(offlineReport.ok, true);
    assert.equal(
      offlineReport.checks.find((c) => c.name === 'sidecar-ipc')?.status,
      'warn',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSidecarKernelMutexPath 与 tryAcquireSidecarKernelMutex 实现跨路径规范化与排他加锁释放', async () => {
  const dir = withTempDir('ovsr-kmutex-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    // 复用既有 workspace 目录链接（node_modules/@ovsr/platform -> packages/platform）验证真实路径别名归一
    const linkAlias = path.resolve(process.cwd(), 'node_modules', '@ovsr', 'platform');
    const linkTarget = path.resolve(process.cwd(), 'packages', 'platform');
    assert.notEqual(
      path.resolve(linkAlias).toLowerCase(),
      path.resolve(linkTarget).toLowerCase(),
    );
    assert.equal(
      resolveSidecarKernelMutexPath(linkAlias),
      resolveSidecarKernelMutexPath(linkTarget),
    );
    const p1 = resolveSidecarKernelMutexPath(dataDir);
    const p2 = resolveSidecarKernelMutexPath(realpathSafe(dataDir));
    assert.equal(p1, p2);
    if (process.platform === 'win32') {
      assert.match(p1, /^\\\\\.\\pipe\\ovsr-sidecar-lock-[0-9a-f]{32}$/);
    } else if (process.platform === 'linux') {
      assert.match(p1, /^\0ovsr-sidecar-lock-[0-9a-f]{32}$/);
    }

    const first = await tryAcquireSidecarKernelMutex(dataDir);
    assert.equal(first.acquired, true);

    const second = await tryAcquireSidecarKernelMutex(dataDir);
    assert.equal(second.acquired, false);
    assert.ok(second.errorCode === 'EADDRINUSE' || second.errorCode === 'EACCES');
    assert.ok(second.message.length > 0);

    // 幂等释放后应立即可重新获取
    await first.handle.release();
    await first.handle.release();

    const third = await tryAcquireSidecarKernelMutex(dataDir);
    assert.equal(third.acquired, true);
    await third.handle.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
