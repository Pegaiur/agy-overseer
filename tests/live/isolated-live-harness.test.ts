// tests/live/isolated-live-harness.test.ts — --profile=next 隔离实机联调套件（仅经 scripts/live.ts 显式触发，三驱动独立子测试与授权模式隔离）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CANONICAL_DRIVER_IDS, type CanonicalDriverId } from '@ovsr/protocol';
import {
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  realpathSafe,
} from '@ovsr/platform';
import { runDoctor } from '@ovsr/platform/doctor';
import { createDriverDoctorProbe } from '@ovsr/drivers/probe';
import { LIVE_WORKTREES_DIR_NAME, type LiveAuthMode, type LiveSuite } from '../../scripts/live.ts';

function resolveSelectedDrivers(): readonly CanonicalDriverId[] {
  const raw = process.env['OVSR_LIVE_DRIVERS']?.trim();
  if (!raw) return [...CANONICAL_DRIVER_IDS];
  const parsed = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is CanonicalDriverId => (CANONICAL_DRIVER_IDS as readonly string[]).includes(s));
  return parsed.length > 0 ? parsed : [...CANONICAL_DRIVER_IDS];
}

function resolveAuthMode(): LiveAuthMode {
  return process.env['OVSR_LIVE_AUTH_MODE'] === 'host-readonly' ? 'host-readonly' : 'isolated';
}

function resolveLiveSuite(): LiveSuite {
  const raw = process.env['OVSR_LIVE_SUITE'];
  if (raw === 'drivers' || raw === 'runtime' || raw === 'all') return raw;
  return 'doctor';
}

function resolveIsolatedDataDir(): { readonly dir: string; readonly owned: boolean } {
  const fromEnv = process.env['OVSR_PLUGIN_DATA']?.trim();
  if (fromEnv && fromEnv.length > 0) {
    assertIsolatedNextDataDir(fromEnv);
    return { dir: realpathSafe(fromEnv), owned: false };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-direct-'));
  return { dir: realpathSafe(tmp), owned: true };
}

function resolveIsolatedHomeDir(): { readonly dir: string; readonly owned: boolean } {
  const fromEnv = process.env['OVSR_LIVE_ISOLATED_HOME']?.trim();
  if (fromEnv && fromEnv.length > 0) {
    assertIsolatedNextDataDir(fromEnv);
    return { dir: realpathSafe(fromEnv), owned: false };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-home-direct-'));
  return { dir: realpathSafe(tmp), owned: true };
}

function buildProbeEnvForAuthMode(
  authMode: LiveAuthMode,
  isolatedHomeDir: string,
): Record<string, string | undefined> {
  if (authMode === 'host-readonly') {
    // host-readonly 模式下严禁覆写宿主 USERPROFILE / HOME / CODEX_HOME / HERMES_HOME
    return { ...process.env };
  }
  const codexHome = path.join(isolatedHomeDir, '.codex');
  const hermesHome = path.join(isolatedHomeDir, '.hermes');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(hermesHome, { recursive: true });
  return {
    ...process.env,
    HOME: isolatedHomeDir,
    USERPROFILE: isolatedHomeDir,
    CODEX_HOME: codexHome,
    HERMES_HOME: hermesHome,
  };
}

test('next 隔离实机环境校验：PLUGIN_DATA 与 worktreesDir 物理隔离且绝未触碰现役目录', () => {
  const { dir: pluginDataDir, owned } = resolveIsolatedDataDir();
  try {
    assertIsolatedNextDataDir(pluginDataDir);

    const homeDir = realpathSafe(os.homedir());
    const forbiddenActivePaths = [
      path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer'),
      path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
      path.join(homeDir, '.codex'),
      path.join(homeDir, '.hermes'),
    ].map((p) => realpathSafe(p).toLowerCase());

    const normalizedData = pluginDataDir.toLowerCase();
    for (const forbidden of forbiddenActivePaths) {
      assert.equal(
        normalizedData === forbidden || normalizedData.startsWith(`${forbidden}${path.sep}`),
        false,
        `实机隔离目录命中现役禁区：${pluginDataDir}`,
      );
    }

    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      pluginDataDir,
    });
    assert.equal(layout.profile, 'next');
    assert.equal(layout.identity.pluginName, 'agy-overseer-next');
    assert.equal(layout.identity.mcpServerName, 'overseer-next');

    const expectedWorktreesRoot = realpathSafe(
      path.join(os.tmpdir(), LIVE_WORKTREES_DIR_NAME),
    ).toLowerCase();
    assert.equal(layout.worktreesDir.toLowerCase(), expectedWorktreesRoot);

    const injectedWorktrees = process.env['OVSR_LIVE_WORKTREES_DIR']?.trim();
    if (injectedWorktrees) {
      const normalizedInjected = realpathSafe(injectedWorktrees).toLowerCase();
      assert.ok(
        normalizedInjected === expectedWorktreesRoot ||
          normalizedInjected.startsWith(`${expectedWorktreesRoot}${path.sep}`),
        `OVSR_LIVE_WORKTREES_DIR 必须严格落在 ${expectedWorktreesRoot} 内`,
      );
    }
  } finally {
    if (owned && fs.existsSync(pluginDataDir)) {
      fs.rmSync(pluginDataDir, { recursive: true, force: true });
    }
  }
});

test('本机三平级驱动独立探活（逐驱动子测试报告，单驱动缺失不影响其余驱动）', async (t) => {
  const suite = resolveLiveSuite();
  if (suite !== 'doctor' && suite !== 'all') {
    t.skip(`当前 --suite=${suite}，跳过 doctor 驱动探活子集。`);
    return;
  }

  const authMode = resolveAuthMode();
  const selectedDrivers = resolveSelectedDrivers();
  const { dir: pluginDataDir, owned } = resolveIsolatedDataDir();
  const { dir: isolatedHomeDir, owned: ownedHome } = resolveIsolatedHomeDir();

  try {
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      pluginDataDir,
    });
    const probeEnv = buildProbeEnvForAuthMode(authMode, isolatedHomeDir);
    const probeOptions =
      authMode === 'host-readonly'
        ? {
            baseTempDir: layout.worktreesDir,
            env: probeEnv,
          }
        : {
            baseTempDir: layout.worktreesDir,
            homeDir: isolatedHomeDir,
            hermesHome: path.join(isolatedHomeDir, '.hermes'),
            commonPaths: [] as const,
            env: probeEnv,
          };

    t.diagnostic(
      `[live:doctor] suite=${suite} authMode=${authMode} drivers=${selectedDrivers.join(',')}`,
    );

    const report = await runDoctor({
      layout,
      workersConfigPath: layout.workersConfigPath,
      probes: selectedDrivers.map((driverId) => createDriverDoctorProbe(driverId, probeOptions)),
    });

    assert.equal(report.profile, 'next');
    assert.equal(report.ipcMajor, 4);
    assert.equal(
      report.ok,
      true,
      `隔离实机诊断存在 fail 项：${JSON.stringify(report.checks.filter((c) => c.status === 'fail'))}`,
    );

    for (const driverId of selectedDrivers) {
      await t.test(`driver:${driverId}`, (sub) => {
        const check = report.checks.find((item) => item.name === `driver:${driverId}`);
        assert.ok(check, `doctor 报告必须包含驱动探活项 driver:${driverId}`);
        sub.diagnostic(`[live:doctor] ${check.name} => status=${check.status} | ${check.detail}`);
        if (check.status !== 'ok') {
          sub.skip(
            `驱动 ${driverId} 当前不可用（${check.status}: ${check.detail}），诚实跳过不降档。`,
          );
        }
      });
    }
  } finally {
    if (owned && fs.existsSync(pluginDataDir)) {
      fs.rmSync(pluginDataDir, { recursive: true, force: true });
    }
    if (ownedHome && fs.existsSync(isolatedHomeDir)) {
      fs.rmSync(isolatedHomeDir, { recursive: true, force: true });
    }
  }
});
