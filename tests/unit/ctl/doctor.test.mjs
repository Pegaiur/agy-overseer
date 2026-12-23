// tests/unit/ctl/doctor.test.mjs — src/ctl/doctor.mjs 平台支持边界、overseer-v4.sqlite、hermes 披露与旧代 v3 识别单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runDoctor } from '../../../src/ctl/doctor.mjs';
import {
  FORBIDDEN_BUNDLE_PATHS,
  STATIC_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES,
} from '../../../src/ctl/bundle-manifest.mjs';
import { WORKERS_FILENAME } from '../../../src/ctl/workers.mjs';
import {
  FORBIDDEN_BUNDLE_PATHS as COMMON_FORBIDDEN_BUNDLE_PATHS,
  STATIC_BUNDLE_FILES as COMMON_STATIC_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES as COMMON_STATIC_RUNTIME_REQUIRED_FILES,
} from '../../../scripts/lib/common.mjs';
import { IPC_MAJOR, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { withTempDir } from '../../support/env.mjs';

function makeWinMemoryFs(existingDirs) {
  const norm = (p) => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const dirSet = new Set(existingDirs.map(norm));
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    statSync(p) {
      if (dirSet.has(norm(p))) {
        return { isDirectory: () => true, isFile: () => false };
      }
      throw enoent(p);
    },
    lstatSync(p) {
      if (dirSet.has(norm(p))) {
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
      }
      throw enoent(p);
    },
    openSync(p) {
      throw enoent(p);
    },
    readFileSync(p) {
      throw enoent(p);
    },
  };
}

test('1. runDoctor platform_support：win32 返回 ok/supported=true，linux/darwin 返回 error/UNSUPPORTED_PLATFORM', async () => {
  const winHome = 'C:\\Users\\demo';
  const winDataDir = 'C:\\Users\\demo\\plugin-data';
  const winFs = makeWinMemoryFs([winHome, winDataDir]);
  const cleanEnv = {};

  // 1) Windows 平台：使用虚拟 Win32 路径与内存 fs 桩，确保 Windows 与 Linux/macOS 双端 CI 稳定通过
  const winRes = await runDoctor({
    userHome: winHome,
    dataDirOverride: winDataDir,
    expectedVersion: OVERSEER_VERSION,
    platform: 'win32',
    env: cleanEnv,
    fsImpl: winFs,
    executorCheck: () => true,
    fetchImpl: async () => new Response('offline', { status: 503 }),
  });
  const winPlat = winRes.checks.find((c) => c.id === 'platform_support');
  assert.ok(winPlat, 'win32 诊断应包含 platform_support 项');
  assert.equal(winPlat.status, 'ok');
  assert.equal(winPlat.platform, 'win32');
  assert.equal(winPlat.supported, true);
  assert.equal(winPlat.code, null);
  assert.equal(winPlat.next, undefined);
  const winEnv = winRes.checks.find((c) => c.id === 'environment');
  assert.equal(winEnv.status, 'ok');
  assert.equal(winEnv.platform, 'win32');
  assert.equal(winRes.ok, true);

  // 2) Linux / macOS 非受支持平台：诚实返回 error/UNSUPPORTED_PLATFORM 并提示仅 Windows 已验证
  for (const nonWin of ['linux', 'darwin']) {
    const res = await runDoctor({
      userHome: `/tmp/ovsr-doctor-${nonWin}`,
      dataDirOverride: `/tmp/ovsr-doctor-${nonWin}/plugin-data`,
      expectedVersion: OVERSEER_VERSION,
      platform: nonWin,
      env: cleanEnv,
      executorCheck: () => true,
      fetchImpl: async () => new Response('offline', { status: 503 }),
    });
    assert.equal(res.ok, false, `${nonWin} 下 runDoctor.ok 应为 false`);
    const plat = res.checks.find((c) => c.id === 'platform_support');
    assert.ok(plat, `${nonWin} 诊断应包含 platform_support 项`);
    assert.equal(plat.status, 'error');
    assert.equal(plat.platform, nonWin);
    assert.equal(plat.supported, false);
    assert.equal(plat.code, 'UNSUPPORTED_PLATFORM');
    assert.match(plat.next, /Windows Antigravity Desktop/);
    assert.match(plat.next, /拒绝非 Windows 启动/);
  }
});

test('2. ctl/doctor：探测 overseer-v4.sqlite、hermes 缺失披露、v4 健康与旧代 v3 识别', async (t) => {
  const dir = withTempDir(t, 'ovsr-doctor-v4-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'overseer-v4.sqlite'), 'stub', 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'sidecar-ipc.json'),
    JSON.stringify({
      ipcMajor: IPC_MAJOR,
      features: ['workspace_v4', 'cases_v1'],
      version: OVERSEER_VERSION,
      instanceId: 'inst-v4',
      port: 49999,
    }),
    'utf8',
  );

  const resV4 = await runDoctor({
    dataDirOverride: dataDir,
    executorCheck: (name) => name === 'codex' || name === 'agy',
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      ipcMajor: IPC_MAJOR,
      features: ['workspace_v4', 'cases_v1'],
      version: OVERSEER_VERSION,
      instanceId: 'inst-v4',
      port: 49999,
      ready: true,
      draining: false,
      activeRuns: 1,
      activeCases: 2,
      waitingCases: 3,
      workersRevision: 0,
      workersStatus: 'ok',
      workerWarnings: [],
    }), { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v4' } }),
  });
  const dataCheck = resV4.checks.find((c) => c.id === 'data_dir');
  assert.equal(dataCheck.dbFile, 'overseer-v4.sqlite');
  assert.equal(dataCheck.v4DbExists, true);
  const execCheck = resV4.checks.find((c) => c.id === 'executors');
  assert.equal(execCheck.hermes, false);
  assert.equal(execCheck.hermesReason, 'executable_not_found');
  const l2V4 = resV4.checks.find((c) => c.id === 'sidecar_l2');
  assert.equal(l2V4.status, 'ok');
  assert.equal(l2V4.activeCases, 2);
  assert.equal(l2V4.waitingCases, 3);

  // 旧代 v3 描述与免 Bearer 健康探测兼容
  fs.writeFileSync(
    path.join(dataDir, 'sidecar-ipc.json'),
    JSON.stringify({
      ipcMajor: 3,
      features: ['workspace_v3'],
      version: OVERSEER_VERSION,
      instanceId: 'inst-v3',
      port: 49998,
    }),
    'utf8',
  );
  const resV3 = await runDoctor({
    dataDirOverride: dataDir,
    executorCheck: () => true,
    fetchImpl: async (_url, init) => {
      assert.equal(init?.headers?.Authorization, undefined, '旧代 v3 探测必须免 Bearer');
      return new Response(JSON.stringify({
        ok: true,
        ipcMajor: 3,
        features: ['workspace_v3'],
        version: OVERSEER_VERSION,
        instanceId: 'inst-v3',
        port: 49998,
        ready: true,
        draining: false,
        activeRuns: 0,
        activeSalons: 1,
        workersRevision: 0,
        workersStatus: 'ok',
        workerWarnings: [],
      }), { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v3' } });
    },
  });
  const l2V3 = resV3.checks.find((c) => c.id === 'sidecar_l2');
  assert.equal(l2V3.status, 'error');
  assert.equal(l2V3.code, 'SIDECAR_PROTOCOL');
  assert.equal(l2V3.legacy, true);
  assert.equal(l2V3.ipcMajor, 3);
  assert.equal(l2V3.activeSalons, 1);

  // 纯 Hermes / 改绑 Hermes 槽位：诚实按有效启用槽位实际 adapter 判定（不再误报 warn）
  fs.writeFileSync(
    path.join(dataDir, WORKERS_FILENAME),
    JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      slots: {
        worker: { adapter: 'hermes-acp' },
        'heavy-worker': { adapter: 'hermes-acp' },
        'agy-expert': { adapter: 'hermes-acp' },
        'gpt-expert': { adapter: 'hermes-acp' },
      },
    }),
    'utf8',
  );
  const resPureHermes = await runDoctor({
    dataDirOverride: dataDir,
    executorCheck: (name) => name === 'hermes',
    fetchImpl: async () => new Response('offline', { status: 503 }),
  });
  const pureHermesExec = resPureHermes.checks.find((c) => c.id === 'executors');
  assert.equal(pureHermesExec.status, 'ok');
  assert.equal(pureHermesExec.hermes, true);
  assert.equal(pureHermesExec.next, undefined);

  const resMissingHermes = await runDoctor({
    dataDirOverride: dataDir,
    executorCheck: (name) => name === 'codex' || name === 'agy',
    fetchImpl: async () => new Response('offline', { status: 503 }),
  });
  const missingHermesExec = resMissingHermes.checks.find((c) => c.id === 'executors');
  assert.equal(missingHermesExec.status, 'warn');
  assert.match(missingHermesExec.next, /hermes-acp/);
});

test('TD-P2-11：静态包白名单由 src/ctl/bundle-manifest.mjs 单一真相源导出并与 scripts/lib/common.mjs 引用同一对象', () => {
  assert.equal(COMMON_STATIC_BUNDLE_FILES, STATIC_BUNDLE_FILES);
  assert.equal(COMMON_STATIC_RUNTIME_REQUIRED_FILES, STATIC_RUNTIME_REQUIRED_FILES);
  assert.equal(COMMON_FORBIDDEN_BUNDLE_PATHS, FORBIDDEN_BUNDLE_PATHS);
  assert.equal(STATIC_BUNDLE_FILES.length, 11);
  assert.equal(STATIC_RUNTIME_REQUIRED_FILES.length, 8);
});
