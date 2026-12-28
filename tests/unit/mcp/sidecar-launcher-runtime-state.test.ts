// tests/unit/mcp/sidecar-launcher-runtime-state.test.ts — SidecarLauncher 运行态读错零 spawn 护栏与离线懒启动单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import { createRuntimeLayout } from '@ovsr/platform';
import { SidecarLauncher } from '@ovsr/mcp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function validRuntimePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: '127.0.0.1',
    port: 43210,
    pid: 12345,
    instanceId: 'inst-launch-1',
    ipcMajor: IPC_MAJOR,
    profile: 'next',
    version: '5.6.0',
    startedAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

test('SidecarLauncher 在 EPERM / EACCES / ENOTDIR / 真实 EISDIR 时 Fail-Closed 抛 SIDECAR_UNAVAILABLE 且零 spawn', async (t) => {
  const dataDir = withTempDir('ovsr-launch-io-');
  const fakeEntry = path.join(dataDir, 'fake-sidecar.mjs');
  fs.writeFileSync(fakeEntry, '// dummy\n', 'utf8');

  const layout = createRuntimeLayout({
    profile: 'next',
    rootDir: REPO_ROOT,
    pluginDataDir: dataDir,
  });

  try {
    const origReadFileSync = fs.readFileSync.bind(fs);
    for (const code of ['EPERM', 'EACCES', 'ENOTDIR'] as const) {
      let spawnCalls = 0;
      const launcher = new SidecarLauncher({
        layout,
        sidecarEntryPath: fakeEntry,
        startTimeoutMs: 200,
        pollIntervalMs: 20,
        spawnSidecar: () => {
          spawnCalls += 1;
        },
      });
      const mock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
        if (args[0] === layout.runtimeStatePath) {
          throw makeErrno(code, `simulated ${code}`);
        }
        return origReadFileSync(...args);
      });
      try {
        await assert.rejects(
          () => launcher.ensureSidecar(),
          (err: unknown) =>
            err instanceof ContractError &&
            err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
            err.details?.['errorCode'] === code,
        );
        assert.equal(spawnCalls, 0, `${code} 时严禁触发 spawnSidecar`);
      } finally {
        mock.mock.restore();
      }
    }

    // 真实目录占据 runtimeStatePath -> EISDIR（io_error）-> Fail-Closed 且零 spawn
    fs.mkdirSync(layout.runtimeStatePath, { recursive: true });
    let eisdirSpawnCalls = 0;
    const eisdirLauncher = new SidecarLauncher({
      layout,
      sidecarEntryPath: fakeEntry,
      startTimeoutMs: 200,
      pollIntervalMs: 20,
      spawnSidecar: () => {
        eisdirSpawnCalls += 1;
      },
    });
    await assert.rejects(
      () => eisdirLauncher.ensureSidecar(),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
        err.details?.['errorCode'] === 'EISDIR',
    );
    assert.equal(eisdirSpawnCalls, 0, '真实 EISDIR 时严禁触发 spawnSidecar');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('SidecarLauncher 在运行态损坏、越代 ipcMajor 或 profile 失配时 Fail-Closed 且零 spawn', async () => {
  const dataDir = withTempDir('ovsr-launch-proto-');
  const fakeEntry = path.join(dataDir, 'fake-sidecar.mjs');
  fs.writeFileSync(fakeEntry, '// dummy\n', 'utf8');

  const layout = createRuntimeLayout({
    profile: 'next',
    rootDir: REPO_ROOT,
    pluginDataDir: dataDir,
  });

  try {
    const cases: readonly { readonly content: string; readonly expectedCode: string }[] = [
      { content: '{corrupt-json', expectedCode: ERROR_CODES.SIDECAR_PROTOCOL },
      {
        content: JSON.stringify(validRuntimePayload({ ipcMajor: undefined })),
        expectedCode: ERROR_CODES.SIDECAR_PROTOCOL,
      },
      {
        content: JSON.stringify(validRuntimePayload({ ipcMajor: { toString: 0 } })),
        expectedCode: ERROR_CODES.SIDECAR_PROTOCOL,
      },
      {
        content: JSON.stringify(validRuntimePayload({ ipcMajor: 3 })),
        expectedCode: ERROR_CODES.SIDECAR_PROTOCOL,
      },
      {
        content: JSON.stringify(validRuntimePayload({ port: 65536 })),
        expectedCode: ERROR_CODES.SIDECAR_PROTOCOL,
      },
      {
        content: JSON.stringify(validRuntimePayload({ profile: 'release' })),
        expectedCode: ERROR_CODES.INSTANCE_MISMATCH,
      },
    ];

    for (const item of cases) {
      fs.writeFileSync(layout.runtimeStatePath, item.content, 'utf8');
      let spawnCalls = 0;
      const launcher = new SidecarLauncher({
        layout,
        sidecarEntryPath: fakeEntry,
        startTimeoutMs: 200,
        pollIntervalMs: 20,
        spawnSidecar: () => {
          spawnCalls += 1;
        },
      });
      await assert.rejects(
        () => launcher.ensureSidecar(),
        (err: unknown) => err instanceof ContractError && err.code === item.expectedCode,
      );
      assert.equal(spawnCalls, 0, `expectedCode=${item.expectedCode} 时严禁触发 spawnSidecar`);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('SidecarLauncher 在 ENOENT 与普通 HTTP 离线端口时仍正常触发 spawnSidecar 懒启动', async () => {
  const dataDir = withTempDir('ovsr-launch-offline-');
  const fakeEntry = path.join(dataDir, 'fake-sidecar.mjs');
  fs.writeFileSync(fakeEntry, '// dummy\n', 'utf8');

  const layout = createRuntimeLayout({
    profile: 'next',
    rootDir: REPO_ROOT,
    pluginDataDir: dataDir,
  });

  try {
    // 1. ENOENT（运行态文件不存在）
    let enoentSpawnCalls = 0;
    const enoentLauncher = new SidecarLauncher({
      layout,
      sidecarEntryPath: fakeEntry,
      startTimeoutMs: 120,
      pollIntervalMs: 20,
      spawnSidecar: () => {
        enoentSpawnCalls += 1;
      },
    });
    await assert.rejects(
      () => enoentLauncher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );
    assert.equal(enoentSpawnCalls, 1);

    // 2. 运行态文件合法但指向已关闭的离线端口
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
    let offlineSpawnCalls = 0;
    const offlineLauncher = new SidecarLauncher({
      layout,
      sidecarEntryPath: fakeEntry,
      startTimeoutMs: 120,
      pollIntervalMs: 20,
      spawnSidecar: () => {
        offlineSpawnCalls += 1;
      },
    });
    await assert.rejects(
      () => offlineLauncher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );
    assert.equal(offlineSpawnCalls, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
