// tests/system/gate6-rework-regressions.test.ts — Gate 6 盲审返工专项回归测试（全分步路径隔离、内核锁防误杀外部实例、未终态在途 Run 门禁、异常自动回退、非 ASCII 路径泄漏与别名 createRequire AST 拦截）

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
} from '@ovsr/protocol';
import { createRuntimeLayout } from '@ovsr/platform';
import { runDoctor } from '@ovsr/platform/doctor';
import { openStore } from '@ovsr/store';
import { assembleRelease } from '../../scripts/build.ts';
import { createReleaseArchive, verifyReleaseArchive } from '../../scripts/release.ts';
import { createZipBuffer, readZipEntries, type ZipInputEntry } from '../../scripts/zip.ts';
import {
  LIVE_WORKTREES_DIR_NAME,
  assertLiveIsolation,
  parseLiveCliOptions,
} from '../../scripts/live.ts';
import { prepareIsolatedChildEnv } from '../../scripts/takeover-helpers.ts';
import {
  assertRehearsalPathIsolated,
  checkIncompleteActiveRuns,
  checkUnreleasedUnknownRuns,
  createRehearsalBackup,
  drainAndStopSidecar,
  probeOldSidecarIdle,
  rollbackFromBackup,
  runTakeoverRehearsal,
  switchPluginFromArchive,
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

function writeTamperedZip(
  dir: string,
  archiveName: string,
  entries: readonly ZipInputEntry[],
): { readonly archivePath: string; readonly checksumPath: string } {
  const zipBuf = createZipBuffer(entries);
  const archivePath = path.join(dir, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  fs.writeFileSync(archivePath, zipBuf);
  fs.writeFileSync(checksumPath, `${sha256Hex(zipBuf)}  ${archiveName}\n`, 'utf8');
  return { archivePath, checksumPath };
}

test('返工回归 1：全部导出分步 API 与 live 守卫均强拦截现役目录、仓内 plugin/ 及正式默认 <temp>/agy-overseer-data', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-iso-');
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeTemp = path.join(tmpRoot, 'temp');
  const safePlugin = path.join(fakeTemp, 'safe-plugin');
  const safeData = path.join(fakeTemp, 'safe-data');
  const safeBackup = path.join(fakeTemp, 'safe-backup');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(safePlugin, { recursive: true });
  fs.mkdirSync(safeData, { recursive: true });
  fs.mkdirSync(safeBackup, { recursive: true });

  const isolation = { homeDir: fakeHome, tempDir: fakeTemp, repoRoot: REPO_ROOT };

  try {
    const forbiddenPaths = [
      path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
      path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
      path.join(fakeHome, '.codex'),
      path.join(fakeHome, '.hermes'),
      path.join(fakeTemp, 'agy-overseer-data'),
      path.join(fakeTemp, 'agy-overseer-worktrees'),
      path.join(fakeTemp, 'agy-overseer-signals'),
      path.join(REPO_ROOT, 'plugin'),
      fakeTemp, // 禁止直接传 tempDir 根
    ];

    for (const bad of forbiddenPaths) {
      assert.throws(
        () => assertRehearsalPathIsolated('target', bad, isolation),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
        `单路径守卫必须拒绝：${bad}`,
      );
    }

    // 所有 7 个可编程导出步骤均各自强拦截现役与正式默认路径
    const badActiveData = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-overseer-data');
    const badReleaseDefaultData = path.join(fakeTemp, 'agy-overseer-data');
    const badRepoPlugin = path.join(REPO_ROOT, 'plugin');

    await assert.rejects(
      () => probeOldSidecarIdle(badActiveData, 1_000, isolation),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => drainAndStopSidecar(badReleaseDefaultData, 1_000, isolation),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => checkUnreleasedUnknownRuns(badActiveData, isolation),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => checkIncompleteActiveRuns(badReleaseDefaultData, isolation),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => createRehearsalBackup(badRepoPlugin, safeData, safeBackup, isolation),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () =>
        switchPluginFromArchive({
          profile: 'release',
          archivePath: path.join(tmpRoot, 'unused.zip'),
          targetPluginDir: badRepoPlugin,
          ...isolation,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () =>
        rollbackFromBackup({
          profile: 'release',
          targetPluginDir: safePlugin,
          targetDataDir: badReleaseDefaultData,
          backup: {
            createdAt: new Date().toISOString(),
            backupDir: safeBackup,
            pluginFiles: [],
            dataFiles: [],
          },
          ...isolation,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // live 隔离守卫同样拦截正式通道默认 <temp>/agy-overseer-data
    assert.throws(
      () =>
        assertLiveIsolation({
          profile: 'next',
          pluginDataDir: badReleaseDefaultData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工回归 2：复制在线实例 sidecar-runtime.json 到演练副本时，内核锁归属校验直接 Fail-Closed 且零 HTTP 请求触达原实例', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-foreign-');
  const replicaDataDir = path.join(tmpRoot, 'replica-data');
  fs.mkdirSync(replicaDataDir, { recursive: true });

  let foreignHitCount = 0;
  const foreignServer = http.createServer((_req, res) => {
    foreignHitCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        instanceId: 'sc-foreign-prod',
        profile: 'release',
        ipcMajor: IPC_MAJOR,
        pid: process.pid,
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
    );
  });

  await new Promise<void>((resolve) => foreignServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = foreignServer.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    // 模拟将在线现役目录的 sidecar-runtime.json + sidecar.lock 原样复制到演练副本（但该副本未持有 OS 内核单飞锁）
    fs.writeFileSync(
      path.join(replicaDataDir, 'sidecar-runtime.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: addr.port,
        pid: process.pid,
        instanceId: 'sc-foreign-prod',
        ipcMajor: IPC_MAJOR,
        profile: 'release',
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(replicaDataDir, 'sidecar.lock'),
      JSON.stringify({
        pid: process.pid,
        instanceId: 'sc-foreign-prod',
        profile: 'release',
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );

    await assert.rejects(
      () => probeOldSidecarIdle(replicaDataDir, 2_000),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INSTANCE_MISMATCH &&
        err.reason === 'foreign_sidecar_runtime',
    );
    await assert.rejects(
      () => drainAndStopSidecar(replicaDataDir, 2_000),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INSTANCE_MISMATCH &&
        err.reason === 'foreign_sidecar_runtime',
    );
    assert.equal(foreignHitCount, 0, '严禁向未持有当前副本内核锁的外部实例发送任何 HTTP 探测或 reload');
  } finally {
    await new Promise<void>((resolve) => foreignServer.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工回归 3：旧 Sidecar 崩溃遗留未恢复 running Run 拒接管 + 切换后验证失败自动停新回退 + 多案精确点查', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-gates-');
  const releaseOut = path.join(tmpRoot, 'release');
  const sampleRepo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(sampleRepo, { recursive: true });

  try {
    const archive = await createReleaseArchive({ profile: 'release', outDir: releaseOut });

    // A. 旧 Sidecar 崩溃无运行态文件，账本残留 status='running' -> 必须被 incomplete_active_runs 门禁拦截
    const crashedData = path.join(tmpRoot, 'crashed-data');
    const crashedPlugin = path.join(tmpRoot, 'crashed-plugin');
    const crashedBackup = path.join(tmpRoot, 'crashed-backup');
    fs.mkdirSync(crashedData, { recursive: true });
    fs.mkdirSync(crashedPlugin, { recursive: true });
    fs.mkdirSync(crashedBackup, { recursive: true });
    const sentinel = path.join(crashedPlugin, 'KEEP_ME.txt');
    fs.writeFileSync(sentinel, 'untouched\n', 'utf8');

    const store = await openStore(path.join(crashedData, 'overseer-v4.sqlite'));
    let activeRunId: string;
    try {
      const started = store.startCase({
        requestId: 'req-crashed-running-1',
        projectId: 'proj-crashed',
        projectRoot: sampleRepo,
        frozenCwd: sampleRepo,
        workspace: {
          cwd: sampleRepo,
          checkoutRoot: sampleRepo,
          checkoutKey: 'direct:proj-crashed',
          repoKey: 'repo-crashed',
          cwdRel: '.',
          gitState: 'non_git',
        },
        workspaceKind: 'direct',
        title: 'Crashed Running Seed',
        brief: 'seed running row without recover',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        instanceId: 'sc-dead',
        canonicalIntent: JSON.stringify({ kind: 'single', adapter: 'agy-acp' }),
      });
      activeRunId = started.runId;
      store.markBeforeSend({ runId: activeRunId, instanceId: 'sc-dead' });
      store.markStarted({ runId: activeRunId, instanceId: 'sc-dead' });
    } finally {
      store.close();
    }

    const incCheck = await checkIncompleteActiveRuns(crashedData);
    assert.equal(incCheck.ok, false);
    assert.deepEqual(incCheck.incompleteRunIds, [activeRunId]);

    await assert.rejects(
      () =>
        runTakeoverRehearsal({
          profile: 'release',
          archivePath: archive.archivePath,
          checksumPath: archive.checksumPath,
          expectedVersion: OVERSEER_VERSION,
          targetPluginDir: crashedPlugin,
          targetDataDir: crashedData,
          backupRootDir: crashedBackup,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'incomplete_active_runs' &&
        Array.isArray(err.details?.['incompleteRunIds']) &&
        (err.details?.['incompleteRunIds'] as string[]).includes(activeRunId),
    );
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched\n');

    // B. 新包验证失败（传入不存在的历史 Case ID）必须自动停新并回退恢复旧插件标记，同时多条历史记录（超过 6144B compact 缩页）按精确点查全部命中
    const rbPlugin = path.join(tmpRoot, 'rb-plugin');
    const rbData = path.join(tmpRoot, 'rb-data');
    const rbBackup = path.join(tmpRoot, 'rb-backup');
    fs.mkdirSync(rbData, { recursive: true });
    fs.mkdirSync(rbBackup, { recursive: true });
    await assembleRelease({ profile: 'release', targetDir: rbPlugin, minify: false });
    const oldMarker = path.join(rbPlugin, 'OLD_MARKER_MUST_RESTORE.txt');
    fs.writeFileSync(oldMarker, 'old-plugin-content\n', 'utf8');

    // 写入 25 条带长标题的历史已完结 Case（触发 compact 6144B 缩页，确认首条历史 Case 也能被精确点查验证）
    const manyStore = await openStore(path.join(rbData, 'overseer-v4.sqlite'));
    const seededCaseIds: string[] = [];
    const seededRunIds: string[] = [];
    try {
      for (let i = 0; i < 25; i += 1) {
        const res = manyStore.startCase({
          requestId: `req-hist-many-${i}`,
          projectId: 'proj-many',
          projectRoot: sampleRepo,
          frozenCwd: sampleRepo,
          workspace: {
            cwd: sampleRepo,
            checkoutRoot: sampleRepo,
            checkoutKey: 'direct:proj-many',
            repoKey: 'repo-many',
            cwdRel: '.',
            gitState: 'non_git',
          },
          workspaceKind: 'direct',
          title: `Historical Case #${i} - ${'X'.repeat(280)}`,
          brief: `brief ${i}`,
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          instanceId: 'sc-old',
          canonicalIntent: JSON.stringify({ kind: 'single', i }),
        });
        manyStore.commitRunSettlementAndAdvance({
          runId: res.runId,
          instanceId: 'sc-old',
          status: 'completed',
          result: { summary: `ok-${i}` },
        });
        seededCaseIds.push(res.caseId);
        seededRunIds.push(res.runId);
      }
    } finally {
      manyStore.close();
    }

    // B1/B2 统一使用严格隔离的离线环境，避免静态包打开看板/查目录时探测宿主真实 codex/hermes
    const bOfflineEnv = createIsolatedOfflineEnv({ rootDir: tmpRoot, includeGit: false });
    try {
      // B1. 传入首条历史 Case/Run（在按 updated_at DESC 排序的末页）精确点查通过
      const okReport = await runTakeoverRehearsal({
        profile: 'release',
        archivePath: archive.archivePath,
        checksumPath: archive.checksumPath,
        expectedVersion: OVERSEER_VERSION,
        targetPluginDir: rbPlugin,
        targetDataDir: rbData,
        backupRootDir: rbBackup,
        expectedHistoricalCaseIds: [seededCaseIds[0]!, seededCaseIds[24]!],
        expectedHistoricalRunIds: [seededRunIds[0]!, seededRunIds[24]!],
        childEnv: bOfflineEnv.env,
      });
      assert.deepEqual(okReport.newBundleVerification.historicalCasesFound, [
        seededCaseIds[0]!,
        seededCaseIds[24]!,
      ]);
      assert.equal(okReport.rollbackVerification.restoredPluginDigestMatch, true);
      assert.equal(fs.existsSync(oldMarker), true);

      // B2. 传入不存在的历史 Case ID -> 新包验证抛错并自动停新、回退复原旧标记且无残留 Sidecar
      await assert.rejects(
        () =>
          runTakeoverRehearsal({
            profile: 'release',
            archivePath: archive.archivePath,
            checksumPath: archive.checksumPath,
            expectedVersion: OVERSEER_VERSION,
            targetPluginDir: rbPlugin,
            targetDataDir: rbData,
            backupRootDir: rbBackup,
            expectedHistoricalCaseIds: ['case-does-not-exist-999'],
            childEnv: bOfflineEnv.env,
          }),
        /未能精确读回历史 Case/,
      );
      assert.equal(fs.existsSync(oldMarker), true, '新包验证失败后必须自动回退复原旧插件目录');
      assert.equal(
        fs.existsSync(path.join(rbData, 'sidecar-runtime.json')),
        false,
        '新包验证失败自动回退后严禁遗留运行中 Sidecar',
      );
    } finally {
      bOfflineEnv.cleanup();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('返工回归 4：非 ASCII 用户名路径泄漏、JSON 双反斜杠 homeDir 与别名 createRequire 非字面量加载均被 verifyReleaseArchive 拦截', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-verify-');
  try {
    const created = await createReleaseArchive({
      profile: 'release',
      outDir: path.join(tmpRoot, 'base'),
    });
    const baseEntries = readZipEntries(fs.readFileSync(created.archivePath));
    const cloneEntries = (): ZipInputEntry[] =>
      baseEntries.map((e) => ({ name: e.name, data: Buffer.from(e.data) }));

    // 1. 非 ASCII 用户名路径泄漏（C:/Users/张三/work 与 C:\\Users\\张三\\work）
    for (const [tag, leak] of [
      ['unicode-slash', 'Path: C:/Users/张三/work/repo\n'],
      ['unicode-backslash', 'Path: C:\\Users\\张三\\work\\repo\n'],
    ] as const) {
      const dir = path.join(tmpRoot, tag);
      fs.mkdirSync(dir, { recursive: true });
      const entries = cloneEntries().map((e) =>
        e.name === 'agy-overseer/README.md'
          ? { name: e.name, data: Buffer.from(`${Buffer.from(e.data).toString('utf8')}\n${leak}`, 'utf8') }
          : e,
      );
      const { archivePath, checksumPath } = writeTamperedZip(dir, created.archiveName, entries);
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /文本路径泄漏/,
        `必须拦截非 ASCII 用户名路径泄漏：${tag}`,
      );
    }

    // 2. 自定义非 Users 主目录在 JSON 中以双反斜杠转义出现
    {
      const dir = path.join(tmpRoot, 'json-escaped-home');
      fs.mkdirSync(dir, { recursive: true });
      const customHome = 'D:\\CustomHome\\devbox';
      const escapedJsonLeak = JSON.stringify({ note: 'D:\\CustomHome\\devbox\\secret' });
      const entries = cloneEntries().map((e) =>
        e.name === 'agy-overseer/README.md'
          ? { name: e.name, data: Buffer.from(`${Buffer.from(e.data).toString('utf8')}\n${escapedJsonLeak}\n`, 'utf8') }
          : e,
      );
      const { archivePath, checksumPath } = writeTamperedZip(dir, created.archiveName, entries);
      assert.throws(
        () =>
          verifyReleaseArchive({
            archivePath,
            checksumPath,
            profile: 'release',
            homeDir: customHome,
          }),
        /文本路径泄漏/,
      );
    }

    // 3. 别名导入 createRequire + 动态变量模块加载必须被 AST 断言拦截
    {
      const dir = path.join(tmpRoot, 'aliased-create-require');
      fs.mkdirSync(dir, { recursive: true });
      const injected =
        'import { createRequire as cr } from "node:module";\nconst dyn = "node:fs";\nconst r = cr(import.meta.url);\nvoid r(dyn);\n';
      const entries = cloneEntries().map((e) =>
        e.name === 'agy-overseer/runtime/run-mcp.mjs'
          ? { name: e.name, data: Buffer.from(`${injected}${Buffer.from(e.data).toString('utf8')}`, 'utf8') }
          : e,
      );
      const { archivePath, checksumPath } = writeTamperedZip(dir, created.archiveName, entries);
      assert.throws(
        () => verifyReleaseArchive({ archivePath, checksumPath, profile: 'release' }),
        /不可静态判定的模块加载表达式/,
      );
    }

    // 4. 校验摘要文件名非同名 <archiveName>.sha256 时必须拒绝（即使内容摘要正确）
    {
      const otherChecksumPath = path.join(tmpRoot, 'base', 'other.txt');
      fs.copyFileSync(created.checksumPath, otherChecksumPath);
      assert.throws(
        () =>
          verifyReleaseArchive({
            archivePath: created.archivePath,
            checksumPath: otherChecksumPath,
            profile: 'release',
          }),
        /校验摘要文件名不匹配/,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工回归 5：重复 --profile 立即拦截、工作树根 Junction 逃逸拦截、runDoctor 跨通道零探测与缺失副本库 Fail-Closed', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-r2-');
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeTemp = path.join(tmpRoot, 'temp');
  const hermesDir = path.join(fakeHome, '.hermes');
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.mkdirSync(fakeTemp, { recursive: true });

  let crossProfileHitCount = 0;
  const releaseServer = http.createServer((_req, res) => {
    crossProfileHitCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        instanceId: 'sc-release-active',
        profile: 'release',
        ipcMajor: IPC_MAJOR,
        pid: process.pid,
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
    );
  });
  await new Promise<void>((resolve) => releaseServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = releaseServer.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    // 1. 重复 --profile 参数包含非 next 值立即 Fail-Closed 拒绝
    assert.throws(
      () => parseLiveCliOptions(['--profile=release', '--profile=next']),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => parseLiveCliOptions(['--profile', 'release', '--profile', 'next']),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 2. 工作树根目录本身通过 Junction/符号链接重定向至 ~/.hermes 时必须拦截（优先建真实 Junction，沙盒 EPERM 时用 resolveReal 注入复现）
    const wtRootLink = path.join(fakeTemp, LIVE_WORKTREES_DIR_NAME);
    let createdRealJunction = false;
    try {
      fs.symlinkSync(hermesDir, wtRootLink, process.platform === 'win32' ? 'junction' : 'dir');
      createdRealJunction = true;
    } catch {
      // 受限沙盒不允许建 Junction 时改用 resolveReal 精确模拟同一路径重定向
    }
    try {
      const normKey = (p: string) => path.resolve(p).toLowerCase();
      const fakeResolveReal = (p: string): string => {
        if (normKey(p) === normKey(wtRootLink)) return fs.realpathSync.native(hermesDir);
        return fs.realpathSync.native(p);
      };
      assert.throws(
        () =>
          assertLiveIsolation({
            profile: 'next',
            pluginDataDir: path.join(fakeTemp, 'safe-data'),
            worktreesDir: path.join(wtRootLink, 'live-run-test'),
            homeDir: fakeHome,
            tempDir: fakeTemp,
            ...(createdRealJunction ? {} : { resolveReal: fakeResolveReal }),
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      );
    } finally {
      // 断言完成后立即移除真实 Junction/符号链接，避免残留到后续子用例的 createRuntimeLayout 校验
      if (createdRealJunction) {
        if (process.platform === 'win32') {
          fs.rmdirSync(wtRootLink);
        } else {
          fs.unlinkSync(wtRootLink);
        }
      }
    }

    // 3. runDoctor 遇跨 profile 运行态文件直接 Fail-Closed，零 HTTP 请求触达 release 实例
    const nextDataDir = path.join(fakeTemp, 'next-data-with-release-state');
    fs.mkdirSync(nextDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(nextDataDir, 'sidecar-runtime.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: addr.port,
        pid: process.pid,
        instanceId: 'sc-release-active',
        ipcMajor: IPC_MAJOR,
        profile: 'release',
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: REPO_ROOT,
      pluginDataDir: nextDataDir,
      homeDir: fakeHome,
      tempDir: fakeTemp,
    });
    const report = await runDoctor({ layout });
    assert.equal(report.ok, false);
    assert.equal(crossProfileHitCount, 0, '跨通道运行态严禁向 release 实例发起任何 HTTP 探测');
    assert.ok(report.checks.some((c) => c.name === 'sidecar-ipc' && c.status === 'fail'));

    // 4. 副本数据目录缺失 overseer-v4.sqlite 时账本双门禁 Fail-Closed 拒绝
    const emptyDataDir = path.join(fakeTemp, 'empty-replica-data');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    const iso = { homeDir: fakeHome, tempDir: fakeTemp, repoRoot: REPO_ROOT };
    await assert.rejects(
      () => checkUnreleasedUnknownRuns(emptyDataDir, iso),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.NOT_FOUND &&
        err.reason === 'replica_db_missing',
    );
    await assert.rejects(
      () => checkIncompleteActiveRuns(emptyDataDir, iso),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.NOT_FOUND &&
        err.reason === 'replica_db_missing',
    );
  } finally {
    await new Promise<void>((resolve) => releaseServer.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工回归 6：dispatchProbe.projectPath 隔离校验、演练主目录隔离，以及新派发超时挂起时主动停稳并完整回退', async () => {
  const tmpRoot = makeTempDir('ovsr-gate6-rw-hang-');
  const releaseOut = path.join(tmpRoot, 'release');
  const pluginDir = path.join(tmpRoot, 'plugin');
  const dataDir = path.join(tmpRoot, 'data');
  const backupDir = path.join(tmpRoot, 'backup');
  const sampleRepo = path.join(tmpRoot, 'sample-repo');
  const binDir = path.join(tmpRoot, 'bin');
  const scenarioFile = path.join(tmpRoot, 'scenario.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(sampleRepo, { recursive: true });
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

  try {
    // 1. prepareIsolatedChildEnv 强制隔离 HOME/USERPROFILE/CODEX_HOME/HERMES_HOME
    const isoEnv = prepareIsolatedChildEnv(tmpRoot);
    try {
      assert.notEqual(isoEnv.env['HOME'], os.homedir());
      assert.notEqual(isoEnv.env['USERPROFILE'], os.homedir());
      assert.ok(isoEnv.env['CODEX_HOME']?.startsWith(isoEnv.env['HOME']!));
      assert.ok(isoEnv.env['HERMES_HOME']?.startsWith(isoEnv.env['HOME']!));
    } finally {
      isoEnv.cleanup();
    }

    const archive = await createReleaseArchive({ profile: 'release', outDir: releaseOut });
    await assembleRelease({ profile: 'release', targetDir: pluginDir, minify: false });
    const oldMarker = path.join(pluginDir, 'OLD_HANG_ROLLBACK_MARKER.txt');
    fs.writeFileSync(oldMarker, 'before-hang\n', 'utf8');

    const store = await openStore(path.join(dataDir, 'overseer-v4.sqlite'));
    store.close();

    // 2. dispatchProbe.projectPath 指向仓根（非隔离临时目录）必须 Fail-Closed 拒绝
    await assert.rejects(
      () =>
        runTakeoverRehearsal({
          profile: 'release',
          archivePath: archive.archivePath,
          checksumPath: archive.checksumPath,
          expectedVersion: OVERSEER_VERSION,
          targetPluginDir: pluginDir,
          targetDataDir: dataDir,
          backupRootDir: backupDir,
          dispatchProbe: { projectPath: REPO_ROOT },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 3. 新派发挂起超时（hang_cancel_ok + waitTimeoutSec=1）-> 主动停稳 Run 并自动回退旧插件与旧库，绝不因 409 BUSY 卡死
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        logPath: path.join(tmpRoot, 'hang-log.json'),
        sessionNewId: 'hang-sess-1',
        promptMode: 'hang_cancel_ok',
      }),
      'utf8',
    );
    const offlineEnv = createIsolatedOfflineEnv({
      rootDir: tmpRoot,
      extraBinDirs: [binDir],
      overrides: { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile },
    });
    const probeEnv = offlineEnv.env;

    await assert.rejects(
      () =>
        runTakeoverRehearsal({
          profile: 'release',
          archivePath: archive.archivePath,
          checksumPath: archive.checksumPath,
          expectedVersion: OVERSEER_VERSION,
          targetPluginDir: pluginDir,
          targetDataDir: dataDir,
          backupRootDir: backupDir,
          dispatchProbe: {
            projectPath: sampleRepo,
            adapter: 'agy-acp',
            brief: 'timeout rollback test',
            waitTimeoutSec: 1,
            env: probeEnv,
          },
          childEnv: probeEnv,
        }),
      /接管后新派发未正常完成/,
    );

    assert.equal(fs.existsSync(oldMarker), true, '新派发超时挂起后必须自动停新并完整回退旧插件');
    assert.equal(
      fs.existsSync(path.join(dataDir, 'sidecar-runtime.json')),
      false,
      '新派发超时回退后严禁遗留运行中 Sidecar',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
