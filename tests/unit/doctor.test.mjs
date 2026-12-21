// src/ctl/doctor.mjs 平台支持边界只读诊断单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';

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

test('runDoctor platform_support：win32 返回 ok/supported=true，linux/darwin 返回 error/UNSUPPORTED_PLATFORM', async () => {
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
