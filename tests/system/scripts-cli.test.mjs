// tests/system/scripts-cli.test.mjs — scripts/live.mjs 真实子进程零副作用导入与 sidecar-logs CLI 端到端脱敏系统测试。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { assertNoLeaks } from '../support/asserts.mjs';
import { REPO_ROOT, withTempDir } from '../support/env.mjs';

const LIVE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live.mjs');

test('1. scripts/live.mjs 子进程 import 零副作用（stdout/stderr 为空）', () => {
  const modHref = pathToFileURL(LIVE_SCRIPT_PATH).href;
  const imported = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(modHref)});`],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
});

test('2. node scripts/live.mjs sidecar-logs CLI 子进程端到端脱敏与 %USERPROFILE% 折叠', (t) => {
  const tmpHome = withTempDir(t, 'agy-live-cli-logs-');
  const diagDir = path.join(tmpHome, '.agy-overseer');
  const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'sidecar_data', 'agy-overseer-run', 'logs');
  fs.mkdirSync(diagDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const fakeCsrf = 'csrf_cli_secret_987654';
  const fakeSkKey = 'sk-proj_cli_test1234567890';
  const fakePlainApiKey = 'plain_cli_api_key_val';
  const fakeBoundarySecret = 'boundary_cli_secret_'.padEnd(95, 'x');

  fs.writeFileSync(
    path.join(diagDir, 'bootstrap-diag.json'),
    JSON.stringify({
      homeWin: path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
      api_key: fakePlainApiKey,
      env: { ANTIGRAVITY_CSRF_TOKEN: fakeCsrf },
    }),
    'utf8',
  );
  const compressiblePadding = (`Bearer ${'z'.repeat(100)}\n`).repeat(37);
  fs.writeFileSync(
    path.join(logsDir, '2026-01-01.log'),
    `password=${fakeBoundarySecret}\n${compressiblePadding}token=${fakeSkKey} ANTIGRAVITY_CSRF_TOKEN=${fakeCsrf}\n`,
    'utf8',
  );

  const cli = spawnSync(process.execPath, [LIVE_SCRIPT_PATH, 'sidecar-logs'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome },
  });
  assert.equal(cli.status, 0, `sidecar-logs CLI 失败：${cli.stderr}`);
  const parsedCli = JSON.parse(cli.stdout);
  assert.equal(parsedCli.diagFileExists, true);
  assertNoLeaks(
    cli.stdout.toLowerCase(),
    [tmpHome, fakeCsrf, fakeSkKey, fakePlainApiKey, fakeBoundarySecret].map((s) => s.toLowerCase()),
    'sidecar-logs CLI 输出',
  );
  assert.ok(cli.stdout.includes('%USERPROFILE%'));
});
