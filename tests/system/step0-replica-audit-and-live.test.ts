// tests/system/step0-replica-audit-and-live.test.ts — Step 0 回归：UTF-8 跨块解码、scripts/live.ts 新参数与 stat 零变更核查、scripts/replica-audit.ts 合成副本审计

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ContractError, ERROR_CODES, IPC_MAJOR, parseWorkersConfig } from '@ovsr/protocol';
import {
  readRuntimeState,
  realpathSafe,
  resolveExecutable,
  resolveHermesExecutable,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  LIVE_WORKTREES_DIR_NAME,
  assertLiveIsolation,
  buildLiveChildEnv,
  captureReadOnlyStatSnapshot,
  diffReadOnlyStatSnapshots,
  listActiveSensitivePaths,
  parseLiveCliOptions,
  selectLiveTestFiles,
} from '../../scripts/live.ts';
import {
  GA_LEGACY_RUNTIME_WARNING_PREFIX,
  buildStrictOfflineAuditEnv,
  parseReplicaAuditCliOptions,
  runReplicaAudit,
} from '../../scripts/replica-audit.ts';
import { createLineRpcClient, prepareIsolatedChildEnv } from '../../scripts/takeover-helpers.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('createLineRpcClient 使用流式 StringDecoder 正确解码跨块切分的多字节 UTF-8 中文与 Emoji', async () => {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const stub = Object.assign(emitter, {
    stdout,
    stdin,
    stderr,
    exitCode: null as number | null,
    kill() {
      stub.exitCode = 0;
      emitter.emit('exit', 0, null);
      return true;
    },
  });
  const fakeChild = stub as unknown as ChildProcessWithoutNullStreams;

  const rpc = createLineRpcClient(fakeChild);
  const text = '中文跨块测试😀验证完成';
  const payload = Buffer.from(
    `${JSON.stringify({ jsonrpc: '2.0', id: 42, result: { text } })}\n`,
    'utf8',
  );

  // 逐 1 字节切分发送，确保所有 3 字节中文与 4 字节 Emoji 均跨越 Buffer 边界
  const waitPromise = rpc.waitResponse(42, 5_000);
  for (let i = 0; i < payload.length; i += 1) {
    stdout.write(payload.subarray(i, i + 1));
  }
  const resp = (await waitPromise) as { result: { text: string } };
  assert.equal(resp.result.text.includes('\uFFFD'), false, '严禁出现 U+FFFD 乱码替换符');
  assert.equal(resp.result.text, text);
});

test('scripts/live.ts 分层参数解析、Windows PATH/Path 归一化、auth-mode 与只读 stat 零变更核查钩子', () => {
  // 1. 默认仅 doctor、isolated、三驱动全选
  const def = parseLiveCliOptions([]);
  assert.equal(def.profile, 'next');
  assert.equal(def.suite, 'doctor');
  assert.equal(def.authMode, 'isolated');
  assert.deepEqual([...def.drivers], ['agy-acp', 'codex-gpt', 'hermes-acp']);

  // 2. 显式分层参数解析与去重
  const parsed = parseLiveCliOptions([
    '--profile=next',
    '--suite=drivers',
    '--driver=agy-acp,codex-gpt,agy-acp',
    '--auth-mode=host-readonly',
    '--node-bin=/custom/node',
  ]);
  assert.equal(parsed.suite, 'drivers');
  assert.deepEqual([...parsed.drivers], ['agy-acp', 'codex-gpt']);
  assert.equal(parsed.authMode, 'host-readonly');
  assert.equal(parsed.nodeBin, '/custom/node');

  // 3. 非法值 Fail-Closed 拒绝
  for (const badArgs of [
    ['--suite=invalid'],
    ['--driver=unknown-driver'],
    ['--driver='],
    ['--auth-mode=write-all'],
    ['--node-bin='],
    ['--profile=release'],
  ]) {
    assert.throws(
      () => parseLiveCliOptions(badArgs),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      `必须拒绝非法参数：${badArgs.join(' ')}`,
    );
  }

  // 4. isolated vs host-readonly 子进程环境变量构造 + PATH/Path 大小写归一化
  const isoHome = path.join(os.tmpdir(), 'fake-iso-home');
  const isoTmp = path.join(os.tmpdir(), 'fake-iso-tmp');
  const baseWithMixedPath = {
    Path: 'C:\\Windows\\System32;C:\\Node',
    PATH: undefined,
    USERPROFILE: 'C:\\HostUser',
    HOME: 'C:\\HostUser',
    CODEX_HOME: 'C:\\HostUser\\.codex',
    HERMES_HOME: 'C:\\HostUser\\.hermes',
    AGY_OVERSEER_WORKER_ROLE: 'reviewer',
  };

  const isolatedEnv = buildLiveChildEnv({
    baseEnv: baseWithMixedPath,
    authMode: 'isolated',
    suite: 'doctor',
    drivers: ['agy-acp'],
    pluginDataDir: path.join(isoTmp, 'data'),
    worktreesDir: path.join(isoTmp, 'wt'),
    isolatedHomeDir: isoHome,
    isolatedTempDir: isoTmp,
  });
  assert.deepEqual(
    Object.keys(isolatedEnv).filter((k) => k.toUpperCase() === 'PATH'),
    ['PATH'],
  );
  assert.equal(isolatedEnv['PATH'], 'C:\\Windows\\System32;C:\\Node');
  assert.equal(isolatedEnv['USERPROFILE'], isoHome);
  assert.equal(isolatedEnv['HOME'], isoHome);
  assert.equal(isolatedEnv['TEMP'], isoTmp);
  assert.equal(isolatedEnv['TMP'], isoTmp);
  assert.equal(isolatedEnv['TMPDIR'], isoTmp);
  assert.equal(isolatedEnv['OVSR_LIVE_AUTH_MODE'], 'isolated');
  assert.equal('AGY_OVERSEER_WORKER_ROLE' in isolatedEnv, false);

  const hostRoEnv = buildLiveChildEnv({
    baseEnv: baseWithMixedPath,
    authMode: 'host-readonly',
    suite: 'doctor',
    drivers: ['hermes-acp'],
    pluginDataDir: path.join(isoTmp, 'data'),
    worktreesDir: path.join(isoTmp, 'wt'),
    isolatedHomeDir: isoHome,
    isolatedTempDir: isoTmp,
  });
  assert.equal(hostRoEnv['USERPROFILE'], 'C:\\HostUser', 'host-readonly 不得覆写宿主 USERPROFILE');
  assert.equal(hostRoEnv['HOME'], 'C:\\HostUser', 'host-readonly 不得覆写宿主 HOME');
  assert.equal(hostRoEnv['OVSR_LIVE_AUTH_MODE'], 'host-readonly');
  assert.equal(hostRoEnv['TEMP'], isoTmp);

  // 5. 纯只读 stat 快照零变更核查钩子 + 现役 SQLite 文件直接监控 + 工作树根与子进程 TEMP 同源对齐 + suite 过滤
  const tmp = makeTempDir('ovsr-stat-hook-');
  try {
    const fileA = path.join(tmp, 'a.txt');
    const missingB = path.join(tmp, 'missing.txt');
    fs.writeFileSync(fileA, 'v1', 'utf8');
    const s1 = captureReadOnlyStatSnapshot([fileA, missingB]);
    const s2 = captureReadOnlyStatSnapshot([fileA, missingB]);
    assert.deepEqual(diffReadOnlyStatSnapshots(s1, s2), []);

    fs.writeFileSync(fileA, 'v2-changed', 'utf8');
    const s3 = captureReadOnlyStatSnapshot([fileA, missingB]);
    const diffs = diffReadOnlyStatSnapshots(s1, s3);
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0]!.path, fileA);

    // 现役敏感列表直接包含 overseer-v4.sqlite 文件路径（避免 NTFS 就地修改不更新父目录 mtime）
    const fakeHome = path.join(tmp, 'home');
    const fakeHostTemp = path.join(tmp, 'host-tmp');
    const sensitive = listActiveSensitivePaths(fakeHome, fakeHostTemp);
    const activeSqlite = path.join(fakeHostTemp, 'agy-overseer-data', 'overseer-v4.sqlite');
    assert.ok(sensitive.includes(activeSqlite));
    fs.mkdirSync(path.dirname(activeSqlite), { recursive: true });
    fs.writeFileSync(activeSqlite, 'db-v1', 'utf8');
    const dbSnap1 = captureReadOnlyStatSnapshot(sensitive);
    fs.appendFileSync(activeSqlite, '-append', 'utf8');
    const dbSnap2 = captureReadOnlyStatSnapshot(sensitive);
    assert.ok(diffReadOnlyStatSnapshots(dbSnap1, dbSnap2).some((d) => d.path === activeSqlite));

    // 验证父进程 assertLiveIsolation 与 buildLiveChildEnv 的 TEMP/OVSR_LIVE_WORKTREES_DIR 100% 同源对齐
    const liveTemp = path.join(fakeHostTemp, 'ovsr-next-live-tmp-align');
    const liveData = path.join(fakeHostTemp, 'ovsr-next-live-data-align');
    const liveWt = path.join(liveTemp, LIVE_WORKTREES_DIR_NAME, 'live-run-align');
    fs.mkdirSync(liveData, { recursive: true });
    fs.mkdirSync(liveWt, { recursive: true });
    const validated = assertLiveIsolation({
      profile: 'next',
      pluginDataDir: liveData,
      worktreesDir: liveWt,
      homeDir: fakeHome,
      tempDir: liveTemp,
      hostTempDir: fakeHostTemp,
    });
    const alignedEnv = buildLiveChildEnv({
      authMode: 'isolated',
      suite: 'doctor',
      drivers: ['agy-acp'],
      pluginDataDir: validated.pluginDataDir,
      worktreesDir: validated.worktreesDir,
      isolatedHomeDir: path.join(fakeHostTemp, 'iso-home-align'),
      isolatedTempDir: liveTemp,
    });
    const childExpectedWtRoot = realpathSafe(
      path.join(alignedEnv['TEMP']!, LIVE_WORKTREES_DIR_NAME),
    ).toLowerCase();
    const injectedWt = realpathSafe(alignedEnv['OVSR_LIVE_WORKTREES_DIR']!).toLowerCase();
    assert.ok(
      injectedWt.startsWith(`${childExpectedWtRoot}${path.sep}`),
      `子进程 expectedWorktreesRoot(${childExpectedWtRoot}) 必须包含 OVSR_LIVE_WORKTREES_DIR(${injectedWt})`,
    );

    // 验证仍拦截宿主现役 <hostTemp>/agy-overseer-data
    assert.throws(
      () =>
        assertLiveIsolation({
          profile: 'next',
          pluginDataDir: path.join(fakeHostTemp, 'agy-overseer-data'),
          homeDir: fakeHome,
          tempDir: liveTemp,
          hostTempDir: fakeHostTemp,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 验证 selectLiveTestFiles 严格按 --suite 筛选，default doctor 绝不拾取其他套件文件
    const liveFixture = path.join(tmp, 'live-fixture');
    const fDoctor = path.join(liveFixture, 'isolated-live-harness.test.ts');
    const fDrivers = path.join(liveFixture, 'drivers', 'agy.test.ts');
    const fRuntime = path.join(liveFixture, 'runtime', 'ipc.test.ts');
    const fExtra = path.join(liveFixture, 'extra.test.ts');
    for (const fp of [fDoctor, fDrivers, fRuntime, fExtra]) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, '// fixture\n', 'utf8');
    }
    assert.deepEqual([...selectLiveTestFiles(liveFixture, 'doctor')], [fDoctor]);
    assert.deepEqual([...selectLiveTestFiles(liveFixture, 'drivers')], [fDrivers]);
    assert.deepEqual([...selectLiveTestFiles(liveFixture, 'runtime')], [fRuntime]);
    assert.equal(selectLiveTestFiles(liveFixture, 'all').length, 4);

    // 验证 prepareIsolatedChildEnv 隔离 APPDATA/LOCALAPPDATA 并大小写不敏感清除 HERMES_CLI_PATH
    const prevHermesMixed = process.env['Hermes_Cli_Path'];
    process.env['Hermes_Cli_Path'] = 'C:\\fake\\hermes.exe';
    try {
      const helperEnv = prepareIsolatedChildEnv(tmp);
      try {
        assert.equal(
          Object.keys(helperEnv.env).some((k) => k.toUpperCase() === 'HERMES_CLI_PATH'),
          false,
        );
        assert.ok(helperEnv.env['APPDATA']?.startsWith(helperEnv.env['HOME']!));
        assert.ok(helperEnv.env['LOCALAPPDATA']?.startsWith(helperEnv.env['HOME']!));
      } finally {
        helperEnv.cleanup();
      }
    } finally {
      if (prevHermesMixed === undefined) delete process.env['Hermes_Cli_Path'];
      else process.env['Hermes_Cli_Path'] = prevHermesMixed;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/replica-audit.ts 合成隔离副本审计：SQLite 完整性、缺 profile 旧运行态 GA 告警（不削弱 readRuntimeState）、零 workerWarnings 与零回写', async () => {
  const tmpRoot = makeTempDir('ovsr-replica-audit-test-');
  const snapshotDir = path.join(tmpRoot, 'snapshot');
  const sampleRepo = path.join(tmpRoot, 'sample-repo');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(sampleRepo, { recursive: true });

  try {
    // 1. CLI 参数强校验与仓内/现役路径拦截
    assert.throws(
      () => parseReplicaAuditCliOptions([]),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    await assert.rejects(
      () => runReplicaAudit({ snapshotDir: REPO_ROOT }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 2. 合成历史 SQLite 数据库（3 Case / 5 Run，含 1 条未终态 running，验证不改写输入副本 + 双游标不等页数线性扫描）
    const store = await openStore(path.join(snapshotDir, 'overseer-v4.sqlite'));
    const seededCaseIds: string[] = [];
    const seededRunIds: string[] = [];
    let activeRunId = '';
    try {
      for (let i = 0; i < 3; i += 1) {
        const started = store.startCase({
          requestId: `req-audit-seed-${i}`,
          projectId: 'proj-audit',
          projectRoot: sampleRepo,
          frozenCwd: sampleRepo,
          workspace: {
            cwd: sampleRepo,
            checkoutRoot: sampleRepo,
            checkoutKey: 'direct:proj-audit',
            repoKey: 'repo-audit',
            cwdRel: '.',
            gitState: 'non_git',
          },
          workspaceKind: 'direct',
          title: `Historical Audit Case ${i}`,
          brief: `synthetic case ${i} for replica audit`,
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          instanceId: 'sc-legacy',
          canonicalIntent: JSON.stringify({ kind: 'single', i }),
        });
        seededCaseIds.push(started.caseId);
        seededRunIds.push(started.runId);
        if (i === 0) {
          store.markBeforeSend({ runId: started.runId, instanceId: 'sc-legacy' });
          store.markStarted({ runId: started.runId, instanceId: 'sc-legacy' });
          activeRunId = started.runId;
        } else {
          store.commitRunSettlementAndAdvance({
            runId: started.runId,
            instanceId: 'sc-legacy',
            status: 'completed',
            result: { summary: `done-${i}` },
          });
        }
      }
      // 额外补 2 条 Run 使 Run 共 5 条（limit=2 时：Run=3 页，Case=2 页，不等页数！）
      const { DatabaseSync } = await import('node:sqlite');
      const rawSeed = new DatabaseSync(path.join(snapshotDir, 'overseer-v4.sqlite'));
      try {
        // 写入原绝对产物路径，验证仅在工作副本清洗而输入副本保持原样
        rawSeed
          .prepare(`UPDATE runs SET result_json = ? WHERE id = ?`)
          .run(
            JSON.stringify({
              summary: 'has-artifact-path',
              reportPath: path.join(tmpRoot, 'forbidden-original-runs', 'report.md'),
              diffPath: path.join(tmpRoot, 'forbidden-original-runs', 'diff.patch'),
            }),
            seededRunIds[1]!,
          );
        const insRun = rawSeed.prepare(
          `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
           SELECT ?, case_id, segment, NULL, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, NULL, NULL, NULL, 'completed', NULL, 'bound', 'done', '{"summary":"extra"}', created_at, started_at, updated_at, ended_at, released_at
           FROM runs WHERE id = ?`,
        );
        for (const extraId of ['run-audit-extra-1', 'run-audit-extra-2']) {
          insRun.run(extraId, seededRunIds[1]!);
          seededRunIds.push(extraId);
        }
      } finally {
        rawSeed.close();
      }
    } finally {
      store.close();
    }

    // 3. 写入缺少 profile 字段的旧版 sidecar-runtime.json 与陈旧 sidecar.lock，验证生产 readRuntimeState 仍 Fail-Closed！
    const runtimePath = path.join(snapshotDir, 'sidecar-runtime.json');
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        host: '127.0.0.1',
        port: 49999,
        pid: 999999,
        instanceId: 'sc-legacy-no-profile',
        ipcMajor: IPC_MAJOR,
        version: '0.0.9',
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(snapshotDir, 'sidecar.lock'),
      JSON.stringify({ pid: 999999, instanceId: 'sc-legacy-no-profile' }),
      'utf8',
    );
    assert.throws(
      () => readRuntimeState(runtimePath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
      '生产 readRuntimeState 必须保持 Fail-Closed，严禁因审计工具而放宽 profile 校验',
    );

    // 4. 写入合法 v2 workers.json（与 plugin/skills/overseer/workers-config.md 同结构）
    const workersJsonText = `${JSON.stringify(
      {
        schemaVersion: 2,
        revision: 1,
        driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
        slots: {
          'gpt-expert': { adapter: 'codex-gpt', enabled: true },
        },
        presets: [],
      },
      null,
      2,
    )}\n`;
    assert.deepEqual(parseWorkersConfig(JSON.parse(workersJsonText)).workerWarnings, []);
    const workersPath = path.join(snapshotDir, 'workers.json');
    fs.writeFileSync(workersPath, workersJsonText, 'utf8');

    // 5. 执行完整只读审计（pageLimit=2 实测 2 页 Case vs 3 页 Run 线性完成，且输入副本零改写）
    const report = await runReplicaAudit({
      snapshotDir,
      profile: 'next',
      pageLimit: 2,
    });

    assert.equal(report.integrityOk, true);
    assert.equal(report.legacyRuntimeMissingProfile, true);
    assert.ok(
      report.runtimeWarnings.some((w) => w.includes(GA_LEGACY_RUNTIME_WARNING_PREFIX)),
      '必须输出明确的 GA 停旧告警',
    );
    assert.deepEqual([...report.removedStaleFiles].sort(), ['sidecar-runtime.json', 'sidecar.lock']);
    assert.equal(report.snapshotUnchanged, true, '输入副本目录与文件元数据必须保持零变更');
    assert.equal(report.workersConfigPresent, true);
    assert.equal(report.workersSource, 'file');
    assert.equal(report.workersStatus, 'ok');
    assert.deepEqual(report.workerWarnings, []);
    assert.equal(report.workersJsonUnchanged, true);
    assert.equal(report.paginationComplete, true);
    assert.equal(report.pagesFetched, 3, '2 页 Case 与 3 页 Run 必须以 max(2,3)=3 页线性完成，严禁复位循环');
    assert.ok(report.sanitizedArtifactPathCount >= 1, '工作副本内原绝对产物路径必须被清洗');
    assert.equal(report.auditedCaseCount, 3);
    assert.equal(report.auditedRunCount, 5);
    assert.deepEqual(report.caseIds, [...seededCaseIds].sort());
    assert.deepEqual(report.runIds, [...seededRunIds].sort());

    // 确认输入副本内的原始 running 记录与 reportPath 均未被审计过程改写
    const { DatabaseSync } = await import('node:sqlite');
    const verifyDb = new DatabaseSync(path.join(snapshotDir, 'overseer-v4.sqlite'), { readOnly: true });
    try {
      const row = verifyDb
        .prepare('SELECT status FROM runs WHERE id = ?')
        .get(activeRunId) as { readonly status?: string };
      assert.equal(row.status, 'running', '输入副本原始 running 状态严禁被审计过程改写');
      const artRow = verifyDb
        .prepare('SELECT result_json FROM runs WHERE id = ?')
        .get(seededRunIds[1]!) as { readonly result_json: string };
      assert.ok(
        JSON.parse(artRow.result_json)['reportPath']?.includes('forbidden-original-runs'),
        '输入副本原始 reportPath 必须保持不变',
      );
    } finally {
      verifyDb.close();
    }

    // 6. 触达 maxBoardPages 上限未扫完时必须 Fail-Closed 抛 TOO_LARGE（严禁静默截断）
    await assert.rejects(
      () => runReplicaAudit({ snapshotDir, profile: 'next', pageLimit: 2, maxBoardPages: 1 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.TOO_LARGE,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('replica-audit：node/codex/hermes 同目录共存隔离与默认 50 条超 512KiB 自适应折半分页完结', async () => {
  const tmpRoot = makeTempDir('ovsr-replica-audit-r2-');
  const mixedNodeDir = path.join(tmpRoot, 'mixed-node');
  const snapshotDir = path.join(tmpRoot, 'large-snapshot');
  const sampleRepo = path.join(tmpRoot, 'sample-repo');
  fs.mkdirSync(mixedNodeDir, { recursive: true });
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(sampleRepo, { recursive: true });

  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const codexName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const hermesName = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
  fs.writeFileSync(path.join(mixedNodeDir, nodeName), 'fake-node', 'utf8');
  fs.writeFileSync(path.join(mixedNodeDir, codexName), 'fake-codex', 'utf8');
  fs.writeFileSync(path.join(mixedNodeDir, hermesName), 'fake-hermes', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(mixedNodeDir, nodeName), 0o755);
    fs.chmodSync(path.join(mixedNodeDir, codexName), 0o755);
    fs.chmodSync(path.join(mixedNodeDir, hermesName), 0o755);
  }

  try {
    // 1. 验证 buildStrictOfflineAuditEnv 不暴露与 node 同目录共存的 codex/hermes
    const offlineEnv = buildStrictOfflineAuditEnv(path.join(tmpRoot, 'audit-env'), {
      nodeBinDir: mixedNodeDir,
    });
    try {
      assert.equal(resolveExecutable('codex', { env: offlineEnv.env }), null);
      assert.equal(resolveExecutable('hermes', { env: offlineEnv.env }), null);
      assert.ok(resolveExecutable('node', { env: offlineEnv.env }));
    } finally {
      offlineEnv.cleanup();
    }

    // 2. 构造 50 Case / 50 Run，每条携带 1000 中文字符简报与 180 字符预览（默认 limit=50 必超 512KiB 触发自适应折半）
    const bigBrief = '简'.repeat(1_000);
    const bigPreview = '预'.repeat(180);
    const store = await openStore(path.join(snapshotDir, 'overseer-v4.sqlite'));
    try {
      for (let i = 0; i < 50; i += 1) {
        const started = store.startCase({
          requestId: `req-big-audit-${i}`,
          projectId: 'proj-big',
          projectRoot: sampleRepo,
          frozenCwd: sampleRepo,
          workspace: {
            cwd: sampleRepo,
            checkoutRoot: sampleRepo,
            checkoutKey: 'direct:proj-big',
            repoKey: 'repo-big',
            cwdRel: '.',
            gitState: 'non_git',
          },
          workspaceKind: 'direct',
          title: `Big Audit Case ${i}`,
          brief: bigBrief,
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          instanceId: 'sc-big',
          canonicalIntent: JSON.stringify({ kind: 'single', i }),
        });
        store.commitRunSettlementAndAdvance({
          runId: started.runId,
          instanceId: 'sc-big',
          status: 'completed',
          result: { summary: bigPreview, preview: bigPreview },
        });
      }
    } finally {
      store.close();
    }

    const report = await runReplicaAudit({ snapshotDir, profile: 'next' });
    assert.equal(report.paginationComplete, true);
    assert.equal(report.auditedCaseCount, 50);
    assert.equal(report.auditedRunCount, 50);
    assert.ok(
      report.minPageLimitUsed < 50,
      `默认 limit=50 超 512KiB 应自动折半，实得 minPageLimitUsed=${report.minPageLimitUsed}`,
    );
    assert.equal(report.snapshotUnchanged, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('replica-audit R3 回归：阻断 POSIX 固定 Hermes 路径、绝不在严格复制前读取原副本 sidecar-runtime.json、且 3×180KiB 超大首屏记录可折半至 limit=1 完成审计', async (t) => {
  const tmpRoot = makeTempDir('ovsr-replica-audit-r3-');
  const snapshotDir = path.join(tmpRoot, 'huge3-snapshot');
  const sampleRepo = path.join(tmpRoot, 'sample-repo');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(sampleRepo, { recursive: true });

  try {
    // 1. 验证 buildStrictOfflineAuditEnv 阻断 POSIX 固定 /opt/homebrew/bin/hermes 路径
    const offlineEnv = buildStrictOfflineAuditEnv(path.join(tmpRoot, 'audit-env'));
    try {
      assert.equal(
        resolveHermesExecutable({
          env: offlineEnv.env,
          platform: 'darwin',
          fsOps: {
            statSync(p: string) {
              if (p === '/opt/homebrew/bin/hermes' || p === '/usr/local/bin/hermes') {
                return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
              }
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            },
            lstatSync(p: string) {
              if (p === '/opt/homebrew/bin/hermes' || p === '/usr/local/bin/hermes') {
                return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
              }
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            },
            accessSync() {},
          },
        }),
        null,
      );
    } finally {
      offlineEnv.cleanup();
    }

    // 2. 验证 3 条各含 180 KiB 简报的合法记录（超过固定 limit=3 的 open_board 512 KiB 预算），
    //    直接经自适应折半 board_list 降至 limit=1 完成全量审计与 workers 校验，且绝不直接 readFileSync 输入副本的 sidecar-runtime.json
    const hugeBrief = 'A'.repeat(180_000);
    const store = await openStore(path.join(snapshotDir, 'overseer-v4.sqlite'));
    try {
      for (let i = 0; i < 3; i += 1) {
        const started = store.startCase({
          requestId: `req-huge3-${i}`,
          projectId: 'proj-huge3',
          projectRoot: sampleRepo,
          frozenCwd: sampleRepo,
          workspace: {
            cwd: sampleRepo,
            checkoutRoot: sampleRepo,
            checkoutKey: 'direct:proj-huge3',
            repoKey: 'repo-huge3',
            cwdRel: '.',
            gitState: 'non_git',
          },
          workspaceKind: 'direct',
          title: `Huge Brief Case ${i}`,
          brief: hugeBrief,
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          instanceId: 'sc-huge3',
          canonicalIntent: JSON.stringify({ kind: 'single', i }),
        });
        store.commitRunSettlementAndAdvance({
          runId: started.runId,
          instanceId: 'sc-huge3',
          status: 'completed',
          result: { summary: `huge-done-${i}` },
        });
      }
    } finally {
      store.close();
    }
    const rawSnapshotRuntimePath = path.join(snapshotDir, 'sidecar-runtime.json');
    fs.writeFileSync(
      rawSnapshotRuntimePath,
      JSON.stringify({ host: '127.0.0.1', port: 49998, pid: 999998, instanceId: 'old', ipcMajor: IPC_MAJOR }),
      'utf8',
    );

    const readSnapshotRuntimeDirectly: string[] = [];
    const origReadFileSync = fs.readFileSync.bind(fs);
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      const target = args[0];
      if (typeof target === 'string') {
        const normTarget = path.resolve(target).toLowerCase();
        if (normTarget === path.resolve(rawSnapshotRuntimePath).toLowerCase()) {
          readSnapshotRuntimeDirectly.push(target);
        }
      }
      return origReadFileSync(...args);
    });

    const report = await runReplicaAudit({ snapshotDir, profile: 'next', pageLimit: 3 });
    assert.deepEqual(
      readSnapshotRuntimeDirectly,
      [],
      'runReplicaAudit 严禁在严格复制拒链前直接读取输入副本中的 sidecar-runtime.json',
    );
    assert.equal(report.legacyRuntimeMissingProfile, true);
    assert.equal(report.integrityOk, true);
    assert.equal(report.paginationComplete, true);
    assert.equal(report.auditedCaseCount, 3);
    assert.equal(report.auditedRunCount, 3);
    assert.equal(report.minPageLimitUsed, 1);
    assert.equal(report.workersSource, 'default');
    assert.equal(report.workersStatus, 'ok');
    assert.deepEqual(report.workerWarnings, []);
    assert.equal(report.snapshotUnchanged, true);

    // 3. 若当前环境允许创建符号链接，实测副本含符号链接 sidecar-runtime.json 在读盘前即 Fail-Closed 拒绝
    const symlinkSnapshot = path.join(tmpRoot, 'symlink-snapshot');
    const outsideTarget = path.join(tmpRoot, 'outside-runtime.json');
    fs.mkdirSync(symlinkSnapshot, { recursive: true });
    fs.writeFileSync(outsideTarget, '{"ipcMajor":4}', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideTarget, path.join(symlinkSnapshot, 'sidecar-runtime.json'), 'file');
      symlinkCreated = true;
    } catch {
      try {
        const outsideDir = path.join(tmpRoot, 'outside-dir');
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.symlinkSync(outsideDir, path.join(symlinkSnapshot, 'sidecar-runtime.json'), 'junction');
        symlinkCreated = true;
      } catch {
        // 受限 Windows 沙盒不允许创建重解析点时，已由上方 readFileSync 顺序断言覆盖
      }
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => runReplicaAudit({ snapshotDir: symlinkSnapshot, profile: 'next' }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
