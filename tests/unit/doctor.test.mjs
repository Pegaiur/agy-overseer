// src/ctl/doctor.mjs 平台支持边界只读诊断单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';

test('runDoctor platform_support：win32 返回 ok/supported=true，linux/darwin 返回 error/UNSUPPORTED_PLATFORM', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-doctor-plat-'));
  const dataDir = path.join(tmpDir, 'plugin-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const cleanEnv = {};

  try {
    // 1) Windows 平台：platform_support 为 ok 且不破坏既有 environment / data_dir 断言
    const winRes = await runDoctor({
      userHome: tmpDir,
      dataDirOverride: dataDir,
      expectedVersion: OVERSEER_VERSION,
      platform: 'win32',
      env: cleanEnv,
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
