// tests/integration/w1a-platform-process.test.ts — 真实子进程 8s 停稳与真实 Git 工作区探测集成测试

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createProcessTreeController,
  isStopEvidenceSettled,
  probeWorkspace,
} from '@ovsr/platform';
import { rmTempDirSafe } from '../support/test-fs.ts';
import { killAndWaitChild } from '../support/test-process.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('真实 Node 子进程：优雅退出停稳、强杀管道收敛与受限环境 taskkill 诚实风险报告', async () => {
  // 1. 收到 stdin 协议取消后优雅退出
  const gracefulChild = spawn(
    process.execPath,
    [
      '-e',
      "process.stdin.resume(); process.stdin.on('data', () => process.exit(0)); setTimeout(() => {}, 30000);",
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );

  try {
    const gracefulCtrl = createProcessTreeController({
      child: gracefulChild,
      budgetMs: 2_000,
      sendProtocolCancel: () => {
        gracefulChild.stdin.write('cancel\n');
        return true;
      },
    });

    const resGraceful = await gracefulCtrl.stop('graceful_test');
    assert.equal(resGraceful.evidence.protocolStop, true);
    assert.equal(resGraceful.evidence.forced, false);
    assert.equal(resGraceful.evidence.exitSeen, true);
    assert.equal(resGraceful.evidence.closeSeen, true);
    assert.equal(resGraceful.evidence.residualRisk, null);
    assert.equal(isStopEvidenceSettled(resGraceful.evidence), true);
  } finally {
    await killAndWaitChild(gracefulChild);
  }

  // 2. 真实子进程经强杀路径退出 -> 验证真实 exit/close 观测与 descendants_unverified 诚实证据
  const forcedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    const forcedCtrl = createProcessTreeController({
      child: forcedChild,
      budgetMs: 2_000,
      skipGracefulWait: true,
      platform: 'win32',
      execTaskkill: async () => {
        forcedChild.kill('SIGKILL');
        return { exitCode: 0, timedOut: false };
      },
    });

    const resForced = await forcedCtrl.stop('force_test');
    assert.equal(resForced.evidence.forced, true);
    assert.equal(resForced.evidence.killExit, 0);
    assert.equal(resForced.evidence.exitSeen, true);
    assert.equal(resForced.evidence.closeSeen, true);
    assert.equal(resForced.evidence.residualRisk, 'descendants_unverified');
    assert.equal(isStopEvidenceSettled(resForced.evidence), false);
  } finally {
    await killAndWaitChild(forcedChild);
  }

  // 3. 默认系统强杀器（Windows 调用真实 taskkill.exe /PID /T /F）：
  // 正常宿主返回 exitSeen=true + descendants_unverified；WMI 受限沙箱超时则诚实报告 kill_timeout（绝不挂死或伪造停稳）
  const realKillChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });

  try {
    const realCtrl = createProcessTreeController({
      child: realKillChild,
      budgetMs: 1_200,
      skipGracefulWait: true,
    });
    const resReal = await realCtrl.stop('real_os_kill');
    assert.equal(resReal.evidence.forced, true);
    assert.equal(isStopEvidenceSettled(resReal.evidence), false);
    assert.ok(
      resReal.evidence.residualRisk === 'descendants_unverified' ||
        resReal.evidence.residualRisk === 'kill_timeout' ||
        resReal.evidence.residualRisk === 'kill_failed',
      `意外的 residualRisk：${String(resReal.evidence.residualRisk)}`,
    );
  } finally {
    await killAndWaitChild(realKillChild);
  }
});

test('真实 Git 仓库与非 Git 目录的 probeWorkspace 只读探测', async () => {
  const dir = makeTempDir('ovsr-git-probe-');
  try {
    const plainDir = path.join(dir, 'plain');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainProbe = await probeWorkspace(plainDir);
    assert.equal(plainProbe.gitState, 'non_git');
    assert.ok(plainProbe.checkoutKey.startsWith('dir:'));
    assert.equal(plainProbe.cwdRel, '.');

    const repoDir = path.join(dir, 'repo');
    const subDir = path.join(repoDir, 'packages', 'app');
    fs.mkdirSync(subDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir, windowsHide: true });

    const gitProbe = await probeWorkspace(subDir);
    assert.equal(gitProbe.gitState, 'git');
    assert.ok(gitProbe.checkoutKey.startsWith('git:'));
    assert.ok(gitProbe.repoKey.startsWith('git:'));
    assert.equal(gitProbe.cwdRel, 'packages/app');
  } finally {
    await rmTempDirSafe(dir);
  }
});
