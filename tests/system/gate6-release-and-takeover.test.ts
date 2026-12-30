// tests/system/gate6-release-and-takeover.test.ts — Gate 6 系统测试：ZIP32 发行归档与负向篡改验包、离线副本接管与逐字节回退演练、scripts/live.ts Fail-Closed 隔离守卫

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  resolvePluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import { readRuntimeState } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { assembleRelease } from '../../scripts/build.ts';
import { RELEASE_BUNDLE_FILES } from '../../scripts/bundle-manifest.ts';
import {
  createReleaseArchive,
  verifyReleaseArchive,
} from '../../scripts/release.ts';
import {
  createZipBuffer,
  readZipEntries,
  type ZipInputEntry,
} from '../../scripts/zip.ts';
import {
  LIVE_WORKTREES_DIR_NAME,
  assertLiveIsolation,
  parseLiveCliOptions,
} from '../../scripts/live.ts';
import {
  assertRehearsalPathsIsolated,
  checkUnreleasedUnknownRuns,
  drainAndStopSidecar,
  runTakeoverRehearsal,
} from '../../scripts/takeover-rehearsal.ts';
import { createIsolatedOfflineEnv, formatWinNodeScriptCmd } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeTamperedArchiveWithValidChecksum(
  dir: string,
  archiveName: string,
  zipBuf: Buffer,
): { readonly archivePath: string; readonly checksumPath: string } {
  const archivePath = path.join(dir, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  fs.writeFileSync(archivePath, zipBuf);
  fs.writeFileSync(checksumPath, `${sha256Hex(zipBuf)}  ${archiveName}\n`, 'utf8');
  return { archivePath, checksumPath };
}

function patchFirstEntryToSymlink(zipBuf: Buffer): Buffer {
  const patched = Buffer.from(zipBuf);
  const cdSig = 0x02014b50;
  for (let i = 0; i <= patched.length - 46; i += 1) {
    if (patched.readUInt32LE(i) === cdSig) {
      // POSIX S_IFLNK (0o120777) 写入高 16 位 externalFileAttributes
      patched.writeUInt32LE((0o120777 << 16) >>> 0, i + 38);
      return patched;
    }
  }
  throw new Error('未找到中央目录头，无法构造符号链接篡改样本。');
}

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return binDir;
}

function initTempGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Rehearsal Sample\n', 'utf8');
  const git = (args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  git(['init']);
  git(['config', 'user.email', 'gate6@example.com']);
  git(['config', 'user.name', 'Gate6 Test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

function createLineRpc(child: ChildProcessWithoutNullStreams) {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let partial = '';

  child.stdout.on('data', (chunk: Buffer) => {
    partial += chunk.toString('utf8');
    let idx = partial.indexOf('\n');
    while (idx !== -1) {
      const line = partial.slice(0, idx).trim();
      partial = partial.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const id = parsed['id'];
        if (typeof id === 'number') {
          const w = waiters.get(id);
          if (w) {
            waiters.delete(id);
            w(parsed);
          } else {
            responses.set(id, parsed);
          }
        }
      }
      idx = partial.indexOf('\n');
    }
  });

  const waitResponse = (id: number, timeoutMs = 15_000) => {
    const existing = responses.get(id);
    if (existing) {
      responses.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 JSON-RPC id=${id} 超时`));
      }, timeoutMs);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  return {
    send(payload: Record<string, unknown>): void {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse,
    async callTool(id: number, name: string, args: Record<string, unknown>) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
      );
      const resp = (await waitResponse(id)) as {
        result: { structuredContent: { ok: boolean; data?: unknown; error?: unknown } };
      };
      return resp.result;
    },
    async close(): Promise<void> {
      if (child.exitCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

test('Gate 6 发行流水线：release 与 next 双 profile 端到端打包、SHA-256 校验、rules/AGENTS.md 通道一致性', async () => {
  const outRoot = makeTempDir('ovsr-gate6-release-both-');
  try {
    for (const profile of ['release', 'next'] as const satisfies readonly PluginProfile[]) {
      const identity = resolvePluginIdentity(profile);
      const outDir = path.join(outRoot, profile);
      const created = await createReleaseArchive({ profile, outDir });

      assert.equal(created.profile, profile);
      assert.equal(created.pluginName, identity.pluginName);
      assert.equal(created.version, OVERSEER_VERSION);
      assert.equal(created.archiveName, `${identity.pluginName}-v${OVERSEER_VERSION}-win-local.zip`);
      assert.ok(fs.existsSync(created.archivePath));
      assert.ok(fs.existsSync(created.checksumPath));
      assert.equal(created.files.length, RELEASE_BUNDLE_FILES.length);

      const checksumText = fs.readFileSync(created.checksumPath, 'utf8');
      assert.equal(checksumText, `${created.sha256}  ${created.archiveName}\n`);

      const verified = verifyReleaseArchive({
        archivePath: created.archivePath,
        checksumPath: created.checksumPath,
        profile,
        expectedVersion: OVERSEER_VERSION,
      });
      assert.equal(verified.sha256, created.sha256);
      assert.equal(verified.files.length, RELEASE_BUNDLE_FILES.length);

      // 核验 rules/AGENTS.md 与对应 profile 完全一致且零路径泄漏
      const entries = readZipEntries(fs.readFileSync(created.archivePath));
      const agentsEntry = entries.find((e) => e.name === `${identity.pluginName}/rules/AGENTS.md`);
      assert.ok(agentsEntry);
      const agentsText = agentsEntry.data.toString('utf8');
      if (profile === 'release') {
        assert.equal(agentsText.includes('overseer-next'), false, 'release 包 rules/AGENTS.md 严禁含 next 通道示例');
        assert.equal(agentsText.includes('agy-overseer-next'), false, 'release 包 rules/AGENTS.md 严禁含 next 插件名');
        assert.ok(agentsText.includes('agy-overseer-worktrees'));
      } else {
        assert.ok(agentsText.includes('overseer-next'));
        assert.ok(agentsText.includes('agy-overseer-next-worktrees'));
      }
    }
  } finally {
    fs.rmSync(outRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 6 负向篡改验包：损坏 sha256、多/缺文件、disabled:false、路径泄漏、.exe、符号链接、双层根与验包失败自动清理', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-tamper-');
  try {
    const baseOut = path.join(tmpRoot, 'base');
    const created = await createReleaseArchive({ profile: 'release', outDir: baseOut });
    const baseEntries = readZipEntries(fs.readFileSync(created.archivePath));
    const toInputEntries = (): ZipInputEntry[] =>
      baseEntries.map((e) => ({ name: e.name, data: Buffer.from(e.data) }));

    // 1. 损坏 .sha256
    {
      const caseDir = path.join(tmpRoot, 'bad-sha');
      fs.mkdirSync(caseDir, { recursive: true });
      const badZip = path.join(caseDir, created.archiveName);
      const badSha = `${badZip}.sha256`;
      fs.copyFileSync(created.archivePath, badZip);
      fs.writeFileSync(badSha, `${'0'.repeat(64)}  ${created.archiveName}\n`, 'utf8');
      assert.throws(
        () => verifyReleaseArchive({ archivePath: badZip, checksumPath: badSha, profile: 'release' }),
        /SHA-256 摘要校验失败/,
      );
    }

    // 2. 多出文件
    {
      const caseDir = path.join(tmpRoot, 'extra-file');
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = [...toInputEntries(), { name: 'agy-overseer/extra.txt', data: Buffer.from('extra') }];
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        new RegExp(`${RELEASE_BUNDLE_FILES.length} 文件白名单`),
      );
    }

    // 3. 缺少文件
    {
      const caseDir = path.join(tmpRoot, 'missing-file');
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = toInputEntries().filter((e) => e.name !== 'agy-overseer/NOTICE');
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        new RegExp(`${RELEASE_BUNDLE_FILES.length} 文件白名单`),
      );
    }

    // 4. plugin.json 含 disabled: false
    {
      const caseDir = path.join(tmpRoot, 'disabled-false');
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = toInputEntries().map((e) => {
        if (e.name !== 'agy-overseer/plugin.json') return e;
        const parsed = JSON.parse(Buffer.from(e.data).toString('utf8')) as Record<string, unknown>;
        parsed['disabled'] = false;
        return { name: e.name, data: Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8') };
      });
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /disabled/,
      );
    }

    // 5. 文本路径泄漏（W:/dev/repos 与 Users/alice）
    for (const [label, leakText] of [
      ['leak-w-dev', 'Built from W:/dev/repos/agy-overseer-next\n'],
      ['leak-users-alice', 'Path C:\\Users\\alice\\project\n'],
    ] as const) {
      const caseDir = path.join(tmpRoot, label);
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = toInputEntries().map((e) =>
        e.name === 'agy-overseer/README.md'
          ? { name: e.name, data: Buffer.from(`${Buffer.from(e.data).toString('utf8')}\n${leakText}`, 'utf8') }
          : e,
      );
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /文本路径泄漏/,
      );
    }

    // 6. .exe 条目
    {
      const caseDir = path.join(tmpRoot, 'exe-entry');
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = [
        ...toInputEntries(),
        { name: 'agy-overseer/runtime/helper.exe', data: Buffer.from('MZ') },
      ];
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /\.exe/,
      );
    }

    // 7. 符号链接属性位（POSIX S_IFLNK）
    {
      const caseDir = path.join(tmpRoot, 'symlink-attr');
      fs.mkdirSync(caseDir, { recursive: true });
      const symlinkZip = patchFirstEntryToSymlink(fs.readFileSync(created.archivePath));
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        symlinkZip,
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /符号链接属性位/,
      );
    }

    // 8. 双层根（agy-overseer/agy-overseer/...）
    {
      const caseDir = path.join(tmpRoot, 'double-root');
      fs.mkdirSync(caseDir, { recursive: true });
      const entries = toInputEntries().map((e) => ({
        name: `agy-overseer/${e.name}`,
        data: e.data,
      }));
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(entries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /双层根目录/,
      );
    }

    // 9. 验包失败后立即自动删除本次生成的 .zip 与 .zip.sha256
    {
      const cleanupOut = path.join(tmpRoot, 'cleanup-on-fail');
      await assert.rejects(
        () =>
          createReleaseArchive({
            profile: 'release',
            outDir: cleanupOut,
            verifyFn: () => {
              throw new Error('simulated_verify_failure');
            },
          }),
        /simulated_verify_failure/,
      );
      const remaining = fs.existsSync(cleanupOut) ? fs.readdirSync(cleanupOut) : [];
      assert.deepEqual(remaining, [], '验包失败后必须立即删除本次生成的 .zip 与 .zip.sha256');
    }

    // 10. 压缩发行归档 dist/board.html 移除小额硬上限并输出膨胀速率软告警，仍硬拦截 >= 10 MiB
    {
      const caseDir = path.join(tmpRoot, 'board-size-advisory');
      fs.mkdirSync(caseDir, { recursive: true });
      const softWarnBoard = Buffer.concat([
        Buffer.from('<!doctype html><meta charset="utf-8">', 'utf8'),
        Buffer.alloc(1600 * 1024, 0x61),
      ]);
      const softEntries = toInputEntries().map((e) =>
        e.name === 'agy-overseer/dist/board.html' ? { name: e.name, data: softWarnBoard } : e,
      );
      const { archivePath, checksumPath } = writeTamperedArchiveWithValidChecksum(
        caseDir,
        created.archiveName,
        createZipBuffer(softEntries),
      );
      const verified = verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' });
      assert.equal(verified.boardHtmlAdvisory?.level, 'warn');
      assert.deepEqual(verified.boardHtmlAdvisory?.reasons, ['growth_rate', 'soft_ceiling']);
      const devVerified = verifyReleaseArchive({ archivePath, checksumPath, profile: 'release', minified: false });
      assert.equal(devVerified.boardHtmlAdvisory, null);

      const overHardCapEntries = toInputEntries().map((e) =>
        e.name === 'agy-overseer/dist/board.html'
          ? { name: e.name, data: Buffer.alloc(10 * 1024 * 1024, 0x61) }
          : e,
      );
      const overDir = path.join(tmpRoot, 'board-over-10mib');
      fs.mkdirSync(overDir, { recursive: true });
      const over = writeTamperedArchiveWithValidChecksum(
        overDir,
        created.archiveName,
        createZipBuffer(overHardCapEntries),
      );
      assert.throws(
        () => verifyReleaseArchive({ archivePath: over.archivePath, checksumPath: over.checksumPath, profile: 'release' }),
        /体积非法/,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Gate 6 离线副本接管与可回退端到端演练：正常全流程 + 未释放 unknown 阻断 + 现役路径 Fail-Closed 守卫', async () => {
  const rehearsalRoot = makeTempDir('ovsr-gate6-takeover-');
  const releaseOutDir = path.join(rehearsalRoot, 'release-out');
  const targetPluginDir = path.join(rehearsalRoot, 'replica-plugin');
  const targetDataDir = path.join(rehearsalRoot, 'replica-data');
  const backupRootDir = path.join(rehearsalRoot, 'backups');
  const sampleRepoDir = path.join(rehearsalRoot, 'sample-repo');
  const isolatedTempDir = path.join(rehearsalRoot, 'tmp');
  const scenarioFile = path.join(rehearsalRoot, 'scenario.json');
  fs.mkdirSync(targetDataDir, { recursive: true });
  fs.mkdirSync(backupRootDir, { recursive: true });
  fs.mkdirSync(isolatedTempDir, { recursive: true });
  initTempGitRepo(sampleRepoDir);

  const binDir = createFakeAgyBinDir(rehearsalRoot);
  const offlineEnv = createIsolatedOfflineEnv({
    rootDir: rehearsalRoot,
    extraBinDirs: [binDir],
    overrides: {
      OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile,
      TEMP: isolatedTempDir,
      TMP: isolatedTempDir,
    },
  });
  const childEnv: Record<string, string | undefined> = offlineEnv.env;

  try {
    // A. 先验证传入现役插件/数据/配置路径时 Fail-Closed 拒演练
    const fakeHome = path.join(rehearsalRoot, 'fake-home');
    const activePlugin = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer');
    const activeData = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer-data');
    const codexDir = path.join(fakeHome, '.codex');
    const hermesDir = path.join(fakeHome, '.hermes');
    const geminiConfigParent = path.join(fakeHome, '.gemini', 'config');

    for (const [badPlugin, badData] of [
      [activePlugin, targetDataDir],
      [targetPluginDir, activeData],
      [targetPluginDir, codexDir],
      [targetPluginDir, hermesDir],
      [geminiConfigParent, targetDataDir],
    ] as const) {
      assert.throws(
        () =>
          assertRehearsalPathsIsolated(
            { targetPluginDir: badPlugin, targetDataDir: badData, backupRootDir },
            fakeHome,
          ),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      );
    }

    // B. 生成真实发行 ZIP + .sha256，同时装配旧插件目录（附旧版本标记文件）并实启旧 Sidecar 写入历史记录
    const archive = await createReleaseArchive({ profile: 'release', outDir: releaseOutDir });
    await assembleRelease({ profile: 'release', targetDir: targetPluginDir, minify: false });
    const oldMarkerPath = path.join(targetPluginDir, 'OLD_PLUGIN_MARKER.txt');
    fs.writeFileSync(oldMarkerPath, 'legacy-static-plugin-before-takeover\n', 'utf8');

    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: path.join(rehearsalRoot, 'log-history.json'),
        sessionNewId: 'hist-sess-1',
        promptReplyText: 'historical run completed before takeover',
      }),
      'utf8',
    );

    const oldMcpChild = spawn(
      process.execPath,
      [
        path.join(targetPluginDir, 'runtime', 'run-mcp.mjs'),
        `--plugin-root=${targetPluginDir}`,
        `--plugin-data=${targetDataDir}`,
      ],
      { cwd: targetPluginDir, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv },
    );
    const oldRpc = createLineRpc(oldMcpChild);
    let historicalCaseId: string;
    let historicalRunId: string;
    try {
      oldRpc.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      });
      await oldRpc.waitResponse(1);

      const dHist = await oldRpc.callTool(2, 'overseer_dispatch', {
        requestId: 'req-gate6-historical-1',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: '接管前历史记录种子',
        projectPath: sampleRepoDir,
      });
      assert.equal(dHist.structuredContent.ok, true);
      const seeded = dHist.structuredContent.data as {
        caseId: string;
        runId: string;
        waitId: string;
      };
      historicalCaseId = seeded.caseId;
      historicalRunId = seeded.runId;

      await oldRpc.callTool(3, 'overseer_wait', {
        targets: [{ kind: 'case', caseId: historicalCaseId, waitId: seeded.waitId }],
        mode: 'all',
        timeoutSec: 15,
      });
      const oldState = readRuntimeState(path.join(targetDataDir, 'sidecar-runtime.json'));
      assert.ok(oldState, '旧插件 Sidecar 必须在线以演练真实排空与停旧');
    } finally {
      await oldRpc.close();
    }

    // C. 准备接管后新派发场景，执行完整离线副本接管与可回退演练
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: path.join(rehearsalRoot, 'log-new.json'),
        sessionNewId: 'new-sess-after-takeover',
        promptReplyText: 'new bundle dispatch after takeover ok',
      }),
      'utf8',
    );

    const report = await runTakeoverRehearsal({
      profile: 'release',
      archivePath: archive.archivePath,
      checksumPath: archive.checksumPath,
      expectedVersion: OVERSEER_VERSION,
      targetPluginDir,
      targetDataDir,
      backupRootDir,
      expectedHistoricalCaseIds: [historicalCaseId],
      expectedHistoricalRunIds: [historicalRunId],
      dispatchProbe: {
        projectPath: sampleRepoDir,
        adapter: 'agy-acp',
        brief: '接管后新包派发验证',
        env: childEnv,
      },
      childEnv,
    });

    assert.equal(report.drainResult.hadRunningSidecar, true);
    assert.equal(report.drainResult.drained, true);
    assert.equal(report.unknownGate.ok, true);
    assert.deepEqual(report.unknownGate.unreleasedRunIds, []);
    assert.equal(report.newBundleVerification.serverName, 'overseer');
    assert.ok(report.newBundleVerification.boardHtmlBytes > 0);
    assert.equal(report.newBundleVerification.boardBootstrapOk, true);
    assert.equal(report.newBundleVerification.boardListOk, true);
    assert.ok(report.newBundleVerification.historicalCasesFound.includes(historicalCaseId));
    assert.ok(report.newBundleVerification.historicalRunsFound.includes(historicalRunId));
    assert.equal(report.newBundleVerification.dispatchedRunStatus, 'completed');
    assert.equal(report.rollbackVerification.restoredPluginDigestMatch, true);
    assert.equal(report.rollbackVerification.restoredDataDigestMatch, true);
    assert.ok(report.rollbackVerification.restartedOldSidecarPid > 0);

    // 确认回退恢复后旧标记文件已复原，且接管后新增的 Run 已被回滚清除、仅留历史记录
    assert.equal(fs.existsSync(oldMarkerPath), true);
    const rolledBackStore = await openStore(path.join(targetDataDir, 'overseer-v4.sqlite'));
    try {
      const runs = rolledBackStore.listRuns({ limit: 20 });
      assert.deepEqual(
        runs.items.map((r) => r.runId),
        [historicalRunId],
        '回退后账本必须逐字节恢复到切换前状态，不含接管后的新 Run',
      );
    } finally {
      rolledBackStore.close();
    }

    // D. 负向验证：副本 SQLite 含未释放 unknown Run 时，Fail-Closed 拒接管并返回未释放 runId 列表
    const unknownDataDir = path.join(rehearsalRoot, 'replica-data-unknown');
    const unknownPluginDir = path.join(rehearsalRoot, 'replica-plugin-unknown');
    const unknownBackupDir = path.join(rehearsalRoot, 'backups-unknown');
    fs.mkdirSync(unknownDataDir, { recursive: true });
    fs.mkdirSync(unknownPluginDir, { recursive: true });
    fs.mkdirSync(unknownBackupDir, { recursive: true });
    const sentinelFile = path.join(unknownPluginDir, 'UNTOUCHED.txt');
    fs.writeFileSync(sentinelFile, 'must-not-be-replaced\n', 'utf8');

    const unknownStore = await openStore(path.join(unknownDataDir, 'overseer-v4.sqlite'));
    let unknownRunId: string;
    try {
      const started = unknownStore.startCase({
        requestId: 'req-seed-unknown-1',
        projectId: 'proj-unknown',
        projectRoot: sampleRepoDir,
        frozenCwd: sampleRepoDir,
        workspace: {
          cwd: sampleRepoDir,
          checkoutRoot: sampleRepoDir,
          checkoutKey: 'direct:proj-unknown',
          repoKey: 'repo-unknown',
          cwdRel: '.',
          gitState: 'git',
        },
        workspaceKind: 'direct',
        title: 'Unknown Gate Seed',
        brief: 'seed unreleased unknown run',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        instanceId: 'sc-crashed',
        canonicalIntent: JSON.stringify({ kind: 'single', adapter: 'agy-acp' }),
      });
      unknownRunId = started.runId;
      unknownStore.markBeforeSend({ runId: unknownRunId, instanceId: 'sc-crashed' });
      unknownStore.markStarted({ runId: unknownRunId, instanceId: 'sc-crashed' });
      // 模拟崩溃恢复落 unknown（released_at IS NULL）
      unknownStore.recover({ instanceId: 'sc-next' });
    } finally {
      unknownStore.close();
    }

    const gateCheck = await checkUnreleasedUnknownRuns(unknownDataDir);
    assert.equal(gateCheck.ok, false);
    assert.deepEqual(gateCheck.unreleasedRunIds, [unknownRunId]);

    await assert.rejects(
      () =>
        runTakeoverRehearsal({
          profile: 'release',
          archivePath: archive.archivePath,
          checksumPath: archive.checksumPath,
          expectedVersion: OVERSEER_VERSION,
          targetPluginDir: unknownPluginDir,
          targetDataDir: unknownDataDir,
          backupRootDir: unknownBackupDir,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'unreleased_unknown_runs' &&
        Array.isArray(err.details?.['unreleasedRunIds']) &&
        (err.details?.['unreleasedRunIds'] as string[]).includes(unknownRunId),
    );
    assert.equal(
      fs.readFileSync(sentinelFile, 'utf8'),
      'must-not-be-replaced\n',
      '命中未释放 unknown 门禁时绝不得替换目标插件目录',
    );
  } finally {
    try {
      await drainAndStopSidecar(targetDataDir, 2_000);
    } catch {
      // 忽略清理异常
    }
    offlineEnv.cleanup();
    try {
      fs.rmSync(rehearsalRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows 句柄延迟释放兜底
    }
  }
});

test('Gate 6 scripts/live.ts Fail-Closed 守卫：拒绝非 next profile、现役插件/数据/凭证目录与越界工作树目录', () => {
  const fakeHome = makeTempDir('ovsr-gate6-live-home-');
  const fakeTemp = makeTempDir('ovsr-gate6-live-tmp-');
  try {
    // 1. 拒绝 --profile=release 与非法 profile
    assert.throws(
      () => parseLiveCliOptions(['--profile=release']),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => parseLiveCliOptions(['--profile', 'release']),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => parseLiveCliOptions(['--profile=invalid']),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.equal(parseLiveCliOptions([]).profile, 'next');
    assert.equal(parseLiveCliOptions(['--profile=next']).profile, 'next');

    // 2. 拒绝现役 agy-overseer 插件目录、现役数据目录、~/.codex、~/.hermes 与 ~/.gemini/config
    const forbiddenDataDirs = [
      path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
      path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer', 'nested'),
      path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
      path.join(fakeHome, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
      path.join(fakeHome, '.codex'),
      path.join(fakeHome, '.hermes'),
      path.join(fakeHome, '.gemini', 'config'),
    ];
    for (const badData of forbiddenDataDirs) {
      assert.throws(
        () =>
          assertLiveIsolation({
            profile: 'next',
            pluginDataDir: badData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
        `live 隔离守卫必须拒绝：${badData}`,
      );
    }

    // 3. 拒绝越界 worktreesDir（必须严格限定在 path.join(tempDir, 'agy-overseer-next-worktrees') 内）
    const safeDataDir = path.join(fakeTemp, 'isolated-live-data');
    assert.throws(
      () =>
        assertLiveIsolation({
          profile: 'next',
          pluginDataDir: safeDataDir,
          worktreesDir: path.join(fakeTemp, 'other-worktrees'),
          homeDir: fakeHome,
          tempDir: fakeTemp,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 4. 合法隔离参数放行
    const validWorktrees = path.join(fakeTemp, LIVE_WORKTREES_DIR_NAME, 'run-1');
    const validated = assertLiveIsolation({
      profile: 'next',
      pluginDataDir: safeDataDir,
      worktreesDir: validWorktrees,
      homeDir: fakeHome,
      tempDir: fakeTemp,
    });
    assert.equal(validated.profile, 'next');
    assert.equal(validated.pluginDataDir, fs.realpathSync.native(fakeTemp) ? path.join(fs.realpathSync.native(fakeTemp), 'isolated-live-data') : safeDataDir);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(fakeTemp, { recursive: true, force: true });
  }
});
