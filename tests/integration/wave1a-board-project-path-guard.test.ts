// tests/integration/wave1a-board-project-path-guard.test.ts — 看板 overseer_board_list 三层对称 projectPath 守卫与历史脏行容错回归

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { normalizeWinPath, resolveKernelMutexPath } from '@ovsr/platform';
import { InvalidParamsError, RootsManager, validateBoardListInput } from '@ovsr/mcp';
import { DriverRegistry } from '@ovsr/drivers';
import { WorkersConfigLoader } from '../../packages/sidecar/src/workers.ts';
import { handleBoardList } from '../../packages/sidecar/src/board-service.ts';
import { openStore } from '@ovsr/store';
import { resolveBoardWorkspaceMatchPaths } from '../../packages/store/src/board-cursor.ts';
import type { NodeSqliteModuleLike } from '../../packages/store/src/db-types.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toLocalhostFileUri(dirPath: string): string {
  const normalized = dirPath.replaceAll('\\', '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file://LOCALHOST/${normalized}`;
  }
  return `file://LOCALHOST${normalized.startsWith('/') ? normalized : `/${normalized}`}`;
}

test('overseer_board_list 三层对称入口（MCP/Sidecar/Store）拒收非法 projectPath、放行 file://LOCALHOST 并容错历史脏行', async () => {
  const tmp = makeTempDir('ovsr-w1a-board-guard-');
  const dbPath = path.join(tmp, 'overseer-v4.sqlite');
  const repoDir = path.join(tmp, 'repo-alpha');
  const workersPath = path.join(tmp, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });

  const store = await openStore(dbPath);
  const drivers = new DriverRegistry();
  const workersLoader = new WorkersConfigLoader(workersPath);
  const sqlite = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  const rawDb = new sqlite.DatabaseSync(dbPath);

  try {
    const now = new Date().toISOString();
    // 写入 1 条合法项目 Case 与 3 条含历史遗留脏路径的 Case / Workspace
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES (?, 'single', ?, ?, ?, 'b', NULL, NULL, '{}', '[]', 'closed', NULL, 1, 1, 0, '[]', 0, 0, ?, ?)`,
      )
      .run('case-valid', 'proj-valid', repoDir, 'valid-case', now, now);
    for (const [id, dirtyRoot] of [
      ['case-dirty-unc', '\\\\legacy-server\\share\\repo'],
      ['case-dirty-ads', 'C:\\legacy\\repo:ads'],
      ['case-dirty-uri', 'file:////legacy-server/share'],
    ] as const) {
      rawDb
        .prepare(
          `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
           VALUES (?, 'single', ?, ?, ?, 'b', NULL, NULL, '{}', '[]', 'closed', NULL, 1, 1, 0, '[]', 0, 0, ?, ?)`,
        )
        .run(id, `proj-${id}`, dirtyRoot, id, now, now);
    }
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, kind, checkout_root, checkout_key, repo_key, lifecycle_json, created_at, updated_at)
         VALUES ('ws-dirty', 'direct', '\\\\legacy-server\\share\\repo', 'dir://legacy-server/share/repo', 'dir://legacy-server/share/repo', ?, ?, ?)`,
      )
      .run(JSON.stringify({ sourceCheckoutRoot: 'file:///C:/legacy%3Aads' }), now, now);

    // 1. 三层入口对全部非法 projectPath 一律 Fail-Closed 拒收（Sidecar 层使用 stub Store，确保自身守卫独立拦截而非靠下游兜底）
    let stubStoreCalls = 0;
    const stubStore = {
      listBoard() {
        stubStoreCalls += 1;
        return store.listBoard();
      },
      listBoardWorkspaces() {
        return store.listBoardWorkspaces();
      },
    };
    const badPaths = [
      'file:///C:/repo%3Aads',
      '\\\\server\\share',
      '//server/share',
      'file:////server/share',
      '\\\\?\\UNC\\server\\share',
      '\\\\.\\pipe\\ovsr',
      '\\\\?\\C:\\a\\b:$DATA',
      'C:foo',
      '\\repo',
      ...(process.platform === 'win32' ? ['/repo', 'file:///C:foo'] : []),
      './relative',
      '.',
    ];
    for (const bad of badPaths) {
      assert.throws(
        () => validateBoardListInput({ projectPath: bad }),
        InvalidParamsError,
        `MCP validateBoardListInput 应拒收：${bad}`,
      );
      await assert.rejects(
        () => handleBoardList({ input: { projectPath: bad }, store: stubStore, drivers, workersLoader }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `Sidecar handleBoardList 应独立拒收：${bad}`,
      );
      assert.equal(stubStoreCalls, 0, `Sidecar handleBoardList 拒收 ${bad} 时绝不应穿透调用 Store`);
      assert.throws(
        () => store.listBoard({ projectPath: bad }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `Store listBoard 应拒收：${bad}`,
      );
      assert.throws(
        () => resolveBoardWorkspaceMatchPaths(rawDb, { projectPath: bad }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `Store resolveBoardWorkspaceMatchPaths 应拒收：${bad}`,
      );
    }

    // 2. 无筛选全量看板遇到历史脏行容错折叠不抛错
    const unfiltered = await handleBoardList({ input: {}, store, drivers, workersLoader });
    assert.equal(unfiltered['totalCaseCount'], 4);

    // 3. 合法 file://LOCALHOST/<abs> 三层均放行并精确命中目标 Case（不因库内脏行中断）
    const localhostUri = toLocalhostFileUri(repoDir);
    assert.doesNotThrow(() => validateBoardListInput({ projectPath: localhostUri }));
    const filteredSidecar = await handleBoardList({
      input: { projectPath: localhostUri },
      store,
      drivers,
      workersLoader,
    });
    assert.equal(filteredSidecar['totalCaseCount'], 1);
    assert.equal((filteredSidecar['cases'] as Array<{ caseId: string }>)[0]?.caseId, 'case-valid');

    const filteredStore = store.listBoard({ projectPath: localhostUri });
    assert.equal(filteredStore.totalCaseCount, 1);
    assert.equal(filteredStore.cases[0]?.caseId, 'case-valid');

    // 显式放行语法级 file://LOCALHOST/C:/repo（即使本机无该目录也不应抛错）
    assert.doesNotThrow(() => validateBoardListInput({ projectPath: 'file://LOCALHOST/C:/repo' }));
    assert.doesNotThrow(() => store.listBoard({ projectPath: 'file://LOCALHOST/C:/repo' }));
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('kernel-mutex：Windows 真实 OS 8.3 短路径与 \\\\?\\ + 尾斜杠算出同一锁端点', (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 win32 卷支持 8.3 短路径');
    return;
  }
  const tmp = makeTempDir('ovsr-kmutex-83-');
  const longDir = path.join(tmp, 'Long Mutex Data Directory');
  fs.mkdirSync(longDir, { recursive: true });
  try {
    const queryShort = (dir: string): string => {
      const res = spawnSync(
        process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe',
        ['/d', '/u', '/c', `for %I in ("${dir}") do @echo %~sI`],
        { encoding: 'utf16le', windowsHide: true, windowsVerbatimArguments: true },
      );
      if (res.error) throw res.error;
      if (res.status !== 0) throw new Error(`cmd.exe 查询 8.3 短路径失败（exit=${res.status}）`);
      return (
        String(res.stdout ?? '')
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? ''
      );
    };

    let candidateLong = longDir;
    let candidateShort = queryShort(longDir);
    const samePath = (a: string, b: string) =>
      normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase();
    if (
      (candidateShort.length === 0 || samePath(candidateShort, candidateLong)) &&
      fs.existsSync('C:\\Program Files')
    ) {
      candidateLong = 'C:\\Program Files';
      candidateShort = queryShort(candidateLong);
    }
    if (candidateShort.length === 0 || samePath(candidateShort, candidateLong)) {
      t.skip('当前宿主卷未提供与长路径不同的 8.3 短路径');
      return;
    }

    const longReal = fs.realpathSync.native(candidateLong);
    const shortReal = fs.realpathSync.native(candidateShort);
    assert.equal(shortReal.toLowerCase(), longReal.toLowerCase());
    const longStat = fs.statSync(candidateLong, { bigint: true });
    const shortStat = fs.statSync(candidateShort, { bigint: true });
    assert.equal(shortStat.dev, longStat.dev);
    assert.equal(shortStat.ino, longStat.ino);

    const base = resolveKernelMutexPath(candidateLong);
    assert.equal(resolveKernelMutexPath(candidateShort), base);
    assert.equal(resolveKernelMutexPath(`\\\\?\\${candidateLong}\\`), base);
    assert.equal(resolveKernelMutexPath(`\\\\?\\${candidateShort}\\`), base);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RootsManager：Windows 下剔除驱动器相对 file:///C:foo 与当前盘根 /repo，仅保留合法绝对根 file:///C:/foo', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 win32 存在驱动器相对 file:///C:foo 语义');
    return;
  }

  // 1. 仅含无效驱动器相对根 -> 过滤为空后报 WORKSPACE_REQUIRED（严禁解析到 cwd\foo）
  const invalidOnly = new RootsManager({
    sendRequest: async () => ({
      roots: [{ uri: 'file:///C:foo' }],
    }),
  });
  invalidOnly.setCapabilities({ supported: true, listChanged: false });
  await assert.rejects(
    () => invalidOnly.resolveUniqueRoot(),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.WORKSPACE_REQUIRED &&
      err.reason === 'no_local_roots',
  );

  // 2. 混合无效驱动器相对根/当前盘根与相邻合法根 file:///C:/foo -> 仅选中 C:\foo
  const mixed = new RootsManager({
    sendRequest: async () => ({
      roots: [
        { uri: 'file:///C:foo' },
        { uri: 'file:///repo' },
        { uri: 'file:///C:/foo' },
      ],
    }),
  });
  mixed.setCapabilities({ supported: true, listChanged: false });
  const chosen = await mixed.resolveUniqueRoot();
  assert.equal(chosen.replaceAll('\\', '/').toLowerCase(), 'c:/foo');
});
