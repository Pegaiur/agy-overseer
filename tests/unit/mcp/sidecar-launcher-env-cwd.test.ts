// tests/unit/mcp/sidecar-launcher-env-cwd.test.ts — 独立 Sidecar 环境变量清洗、cwd 固定与入口绝对化回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  WORKER_ROLE_ENV_KEY,
  buildSidecarEnv,
  buildWorkerEnv,
  createRuntimeLayout,
  hasWorkerRoleEnv,
  realpathSafe,
} from '@ovsr/platform';
import { SidecarLauncher } from '@ovsr/mcp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

interface CapturedChildProbe {
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly hasAntigravityUpper: boolean;
  readonly hasAntigravityLower: boolean;
  readonly hasPluginUpper: boolean;
  readonly hasPluginLower: boolean;
  readonly ovsrKeep: string | null;
  readonly workerRoleUpper: string | null;
  readonly workerRoleLower: string | null;
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw.length > 0) {
        return JSON.parse(raw) as T;
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`等待子进程观测文件超时：${filePath}`);
}

function writeProbeScript(scriptPath: string, outputPath: string): void {
  const code = [
    "import fs from 'node:fs';",
    `const outPath = ${JSON.stringify(outputPath)};`,
    'const env = process.env;',
    'const keys = Object.keys(env);',
    'const payload = {',
    '  cwd: process.cwd(),',
    '  argv: process.argv.slice(2),',
    "  hasAntigravityUpper: keys.some((k) => k === 'ANTIGRAVITY_CSRF_TOKEN' || k === 'ANTIGRAVITY_TEST_LEAK'),",
    "  hasAntigravityLower: keys.some((k) => k.toLowerCase().startsWith('antigravity_')),",
    "  hasPluginUpper: keys.some((k) => k === 'PLUGIN_DATA' || k === 'PLUGIN_TEST_LEAK'),",
    "  hasPluginLower: keys.some((k) => k.toLowerCase().startsWith('plugin_')),",
    "  ovsrKeep: env['OVSR_TEST_KEEP'] ?? null,",
    "  workerRoleUpper: env['AGY_OVERSEER_WORKER_ROLE'] ?? null,",
    "  workerRoleLower: env['agy_overseer_worker_role'] ?? null,",
    '};',
    'fs.writeFileSync(outPath, JSON.stringify(payload), "utf8");',
    'process.exit(0);',
  ].join('\n');
  fs.writeFileSync(scriptPath, `${code}\n`, 'utf8');
}

test('buildSidecarEnv 剔除宿主敏感前缀且保留既有防递归角色，不破坏 buildWorkerEnv 契约', () => {
  const input = Object.freeze({
    PATH: 'C:\\Windows\\System32',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem',
    OVSR_CUSTOM_FLAG: 'keep-me',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
    antigravity_host_id: 'secret-host',
    PLUGIN_DATA: 'C:\\active\\data',
    plugin_secret: 'nope',
    agy_overseer_worker_role: 'acp',
    NON_STRING: 42,
    UNDEF_VAL: undefined,
  });

  const sidecarEnv = buildSidecarEnv(input);
  assert.equal(sidecarEnv['PATH'], 'C:\\Windows\\System32');
  assert.equal(sidecarEnv['HTTPS_PROXY'], 'http://127.0.0.1:7890');
  assert.equal(sidecarEnv['NODE_EXTRA_CA_CERTS'], 'C:\\certs\\corp.pem');
  assert.equal(sidecarEnv['OVSR_CUSTOM_FLAG'], 'keep-me');
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in sidecarEnv, false);
  assert.equal('antigravity_host_id' in sidecarEnv, false);
  assert.equal('PLUGIN_DATA' in sidecarEnv, false);
  assert.equal('plugin_secret' in sidecarEnv, false);
  assert.equal('NON_STRING' in sidecarEnv, false);
  assert.equal('UNDEF_VAL' in sidecarEnv, false);
  // 关键：保留既有角色变量（含大小写变体），且不额外注入默认角色
  assert.equal(sidecarEnv['agy_overseer_worker_role'], 'acp');
  assert.equal(hasWorkerRoleEnv(sidecarEnv), true);

  const cleanHostEnv = buildSidecarEnv({
    PATH: '/usr/bin',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
    PLUGIN_ROOT: '/tmp/plugin',
  });
  assert.equal(hasWorkerRoleEnv(cleanHostEnv), false);
  assert.equal(WORKER_ROLE_ENV_KEY in cleanHostEnv, false);

  // buildWorkerEnv 仍清除旧大小写角色键并注入唯一规范键
  const workerEnv = buildWorkerEnv(input, 'reviewer');
  assert.equal(workerEnv[WORKER_ROLE_ENV_KEY], 'reviewer');
  assert.equal('agy_overseer_worker_role' in workerEnv, false);
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in workerEnv, false);
  assert.equal('PLUGIN_DATA' in workerEnv, false);
});

test('SidecarLauncher 真实拉起：同盘相对入口绝对化、cwd 固定 os.tmpdir()、显式 env 清洗且保留防递归角色', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-launcher-data-'));
  // 构造与当前 process.cwd() 同盘的隔离临时目录，确保 path.relative 产出真正的相对路径（防 Windows 跨盘退化为绝对路径）
  const devTempBase = path.join(REPO_ROOT, 'dev-temp');
  fs.mkdirSync(devTempBase, { recursive: true });
  const sameDriveDir = fs.mkdtempSync(path.join(devTempBase, 'ovsr-launcher-rel-'));
  const probeScript = path.join(sameDriveDir, 'fake-sidecar-probe.mjs');
  const probeOut = path.join(dataDir, 'probe-out.json');

  try {
    writeProbeScript(probeScript, probeOut);
    const relativeEntry = path.relative(process.cwd(), probeScript);
    assert.equal(
      path.isAbsolute(relativeEntry),
      false,
      `回归用例必须使用真正的相对入口路径，实际得到：${relativeEntry}`,
    );

    const layout = createRuntimeLayout({
      profile: 'next',
      rootDir: REPO_ROOT,
      pluginDataDir: dataDir,
    });
    const launcher = new SidecarLauncher({
      layout,
      sidecarEntryPath: relativeEntry,
      startTimeoutMs: 400,
      pollIntervalMs: 30,
      env: {
        ...process.env,
        ANTIGRAVITY_CSRF_TOKEN: 'leaked-token',
        antigravity_window: 'leaked-win',
        PLUGIN_DATA: 'leaked-plugin-data',
        plugin_flag: 'leaked-plugin',
        OVSR_TEST_KEEP: 'ok-explicit',
        agy_overseer_worker_role: 'acp',
      },
    });

    await assert.rejects(
      () => launcher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );

    const captured = await waitForFileJson<CapturedChildProbe>(probeOut);
    assert.equal(realpathSafe(captured.cwd), realpathSafe(os.tmpdir()));
    assert.equal(captured.hasAntigravityUpper, false);
    assert.equal(captured.hasAntigravityLower, false);
    assert.equal(captured.hasPluginUpper, false);
    assert.equal(captured.hasPluginLower, false);
    assert.equal(captured.ovsrKeep, 'ok-explicit');
    assert.equal(
      (captured.workerRoleUpper ?? captured.workerRoleLower)?.toLowerCase(),
      'acp',
    );
    assert.ok(captured.argv.includes('--profile=next'));
    assert.ok(captured.argv.includes(`--plugin-root=${layout.rootDir}`));
    assert.ok(captured.argv.includes(`--plugin-data=${layout.pluginDataDir}`));
  } finally {
    fs.rmSync(sameDriveDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('SidecarLauncher 省略 options.env 时仍清洗继承的 process.env，且空白入口 Fail-Closed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-launcher-inherit-'));
  const probeScript = path.join(dataDir, 'fake-sidecar-inherit.mjs');
  const probeOut = path.join(dataDir, 'probe-inherit.json');
  const prevAgy = process.env['ANTIGRAVITY_TEST_LEAK'];
  const prevPlugin = process.env['PLUGIN_TEST_LEAK'];
  const prevKeep = process.env['OVSR_TEST_KEEP'];

  try {
    writeProbeScript(probeScript, probeOut);
    const layout = createRuntimeLayout({
      profile: 'next',
      rootDir: REPO_ROOT,
      pluginDataDir: dataDir,
    });

    // 1. 空白入口严禁经 path.resolve('') 静默解析为 process.cwd()
    const blankLauncher = new SidecarLauncher({
      layout,
      sidecarEntryPath: '   ',
      startTimeoutMs: 300,
    });
    await assert.rejects(
      () => blankLauncher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );

    // 2. 省略 options.env 时，启动时刻从 process.env 读取并清洗
    process.env['ANTIGRAVITY_TEST_LEAK'] = 'should-be-stripped';
    process.env['PLUGIN_TEST_LEAK'] = 'should-be-stripped';
    process.env['OVSR_TEST_KEEP'] = 'ok-inherited';

    const inheritLauncher = new SidecarLauncher({
      layout,
      sidecarEntryPath: probeScript,
      startTimeoutMs: 400,
      pollIntervalMs: 30,
    });
    await assert.rejects(
      () => inheritLauncher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );

    const captured = await waitForFileJson<CapturedChildProbe>(probeOut);
    assert.equal(realpathSafe(captured.cwd), realpathSafe(os.tmpdir()));
    assert.equal(captured.hasAntigravityUpper, false);
    assert.equal(captured.hasPluginUpper, false);
    assert.equal(captured.ovsrKeep, 'ok-inherited');
  } finally {
    if (prevAgy === undefined) delete process.env['ANTIGRAVITY_TEST_LEAK'];
    else process.env['ANTIGRAVITY_TEST_LEAK'] = prevAgy;
    if (prevPlugin === undefined) delete process.env['PLUGIN_TEST_LEAK'];
    else process.env['PLUGIN_TEST_LEAK'] = prevPlugin;
    if (prevKeep === undefined) delete process.env['OVSR_TEST_KEEP'];
    else process.env['OVSR_TEST_KEEP'] = prevKeep;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('SidecarLauncher 在 Worker 上下文拉起真实 Sidecar 入口时保留防递归角色并 Fail-Closed 拒启', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-launcher-recursion-'));
  try {
    const layout = createRuntimeLayout({
      profile: 'next',
      rootDir: REPO_ROOT,
      pluginDataDir: dataDir,
    });
    const launcher = new SidecarLauncher({
      layout,
      startTimeoutMs: 1_200,
      pollIntervalMs: 60,
      env: {
        ...process.env,
        AGY_OVERSEER_WORKER_ROLE: 'acp',
      },
    });
    await assert.rejects(
      () => launcher.ensureSidecar(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_UNAVAILABLE,
    );
    assert.equal(fs.existsSync(layout.runtimeStatePath), false, '防递归拒启后不得写出 sidecar-runtime.json');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
