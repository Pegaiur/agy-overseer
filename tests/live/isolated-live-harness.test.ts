// tests/live/isolated-live-harness.test.ts — --profile=next 隔离实机联调套件（仅经 scripts/live.ts 显式触发，强校验零干扰现役目录与诚实驱动探活）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  realpathSafe,
} from '@ovsr/platform';
import { runDoctor } from '@ovsr/platform/doctor';
import { createDriverDoctorProbe } from '@ovsr/drivers/probe';
import { LIVE_WORKTREES_DIR_NAME } from '../../scripts/live.ts';

const LIVE_DRIVER_IDS = ['agy-acp', 'codex-gpt', 'hermes-acp'] as const;

function resolveIsolatedDataDir(): { readonly dir: string; readonly owned: boolean } {
  const fromEnv = process.env['OVSR_PLUGIN_DATA']?.trim();
  if (fromEnv && fromEnv.length > 0) {
    assertIsolatedNextDataDir(fromEnv);
    return { dir: realpathSafe(fromEnv), owned: false };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-direct-'));
  return { dir: realpathSafe(tmp), owned: true };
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

function resolveIsolatedHomeDir(): { readonly dir: string; readonly owned: boolean } {
  const fromEnv = process.env['OVSR_LIVE_ISOLATED_HOME']?.trim();
  if (fromEnv && fromEnv.length > 0) {
    assertIsolatedNextDataDir(fromEnv);
    return { dir: realpathSafe(fromEnv), owned: false };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-home-direct-'));
  return { dir: realpathSafe(tmp), owned: true };
}

function buildIsolatedProbeEnv(isolatedHomeDir: string): Record<string, string | undefined> {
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

test('本机三平级驱动诚实探活（agy-acp / codex-gpt / hermes-acp）：隔离宿主配置目录，缺失驱动如实跳过实机回合，严禁静默降档或伪造通过', async (t) => {
  const { dir: pluginDataDir, owned } = resolveIsolatedDataDir();
  const { dir: isolatedHomeDir, owned: ownedHome } = resolveIsolatedHomeDir();
  try {
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      pluginDataDir,
    });

    const isolatedProbeEnv = buildIsolatedProbeEnv(isolatedHomeDir);
    const isolatedHermesHome = path.join(isolatedHomeDir, '.hermes');
    const probeOptions = {
      baseTempDir: layout.worktreesDir,
      homeDir: isolatedHomeDir,
      hermesHome: isolatedHermesHome,
      commonPaths: [] as const,
      env: isolatedProbeEnv,
    };

    const report = await runDoctor({
      layout,
      workersConfigPath: layout.workersConfigPath,
      probes: LIVE_DRIVER_IDS.map((driverId) => createDriverDoctorProbe(driverId, probeOptions)),
    });

    assert.equal(report.profile, 'next');
    assert.equal(report.ipcMajor, 4);
    assert.equal(
      report.ok,
      true,
      `隔离实机诊断存在 fail 项：${JSON.stringify(report.checks.filter((c) => c.status === 'fail'))}`,
    );

    const unavailableDrivers: string[] = [];
    for (const driverId of LIVE_DRIVER_IDS) {
      const check = report.checks.find((item) => item.name === `driver:${driverId}`);
      assert.ok(check, `doctor 报告必须包含驱动探活项 driver:${driverId}`);
      t.diagnostic(`[live:doctor] ${check.name} => status=${check.status} | ${check.detail}`);
      if (check.status !== 'ok') {
        unavailableDrivers.push(`${driverId}(${check.status}: ${check.detail})`);
      }
    }

    if (unavailableDrivers.length > 0) {
      t.skip(
        `部分本机真实驱动不可用，诚实跳过实机外部驱动回合（不降档、不伪造通过）：${unavailableDrivers.join('; ')}`,
      );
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
