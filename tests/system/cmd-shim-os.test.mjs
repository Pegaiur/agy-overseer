// 系统层 Windows 实测：resolveSpawnSpec 真实 .cmd 参数转义与 .cmd Git shim 调用验证。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWorktreeManager, resolveGitExe } from '../../src/adapters/worktrees.mjs';
import { resolveSpawnSpec } from '../../src/platform/discovery.mjs';
import { withTempDir } from '../support/env.mjs';

test('Windows 真实 .cmd shim 参数转义（= , ; % \\% 空串）与真实 .cmd Git shim 执行', { skip: process.platform !== 'win32' }, async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-cmd-shim-');
  const helperJs = path.join(tmpDir, 'echo.mjs');
  const shimCmd = path.join(tmpDir, 'echo-args.cmd');
  fs.writeFileSync(helperJs, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  fs.writeFileSync(shimCmd, `@echo off\r\n"${process.execPath}" "${helperJs}" %*\r\n`);

  const testArgs = [
    '--include-default-customizations=false',
    'a,b;c',
    '',
    'space arg',
    'C:\\trailing\\',
    'C:\\dir\\%OVSR_SECRET_VAR%',
    'C:\\dir\\\\%OVSR_SECRET_VAR%\\tail\\',
    '%OVSR_SECRET_VAR%',
    'x & echo BAD',
  ];
  const spec = resolveSpawnSpec(shimCmd, testArgs, { platform: 'win32' });
  const res = spawnSync(spec.exe, spec.args, {
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    encoding: 'utf8',
    env: { ...process.env, OVSR_SECRET_VAR: 'EXPANDED' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), testArgs);

  const realGit = resolveGitExe();
  const gitShim = path.join(tmpDir, 'git-shim.cmd');
  const shimMarker = path.join(tmpDir, 'shim-ran.txt');
  fs.writeFileSync(gitShim, `@echo off\r\necho ran > "${shimMarker}"\r\n"${realGit}" %*\r\n`);
  const wt = createWorktreeManager({ resolveExe: () => gitShim });
  const probe = await wt.inspectGitStatus(tmpDir);
  assert.equal(fs.existsSync(shimMarker), true, '必须实际经由 .cmd git shim 执行而非回退默认 git.exe');
  assert.equal(probe.ok, true);
  assert.equal(probe.isGitRepo, false);
  assert.equal(typeof probe.entries, 'object');
});
