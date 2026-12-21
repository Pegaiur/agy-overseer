// scripts/live.mjs v3.0 单元测试：顶层守卫、纯重载隔离、七阶段早停、L1–L3 探针（全量 10 工具）、敏感信息零泄露与分层 DAG 无环守卫。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION, TOOL_DEFS } from '../../src/shared/contract.mjs';
import {
  EXIT_CODES,
  LiveStageError,
  buildWorkspaceUri,
  checkBuild,
  checkMcpContract,
  collectSidecarLogs,
  decodeReloadReply,
  formatDiagnostic,
  installPlugin,
  isDirectCliExecution,
  parseDescriptor,
  parseReloadArgs,
  probeInstalledMcp,
  readHealth,
  readTrustedDescriptor,
  refreshMcp,
  reloadSidecar,
  runReload,
  sanitizeSidecarLogText,
  uninstallPlugin,
  verifyInstall,
  verifySidecar,
} from '../../scripts/live.mjs';
import { EXPECTED_MCP_TOOLS, assertInside } from '../../scripts/lib/common.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIVE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live.mjs');
const REAL_TMP_BASE = fs.realpathSync(os.tmpdir());

function mkTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(REAL_TMP_BASE, prefix)));
}

function makeFakeRepo(rootDir, { version = OVERSEER_VERSION, omitArtifact = null } = {}) {
  const files = {
    'dist/agy-overseer/dist/board.html': '<!doctype html><html><body>board</body></html>',
    'dist/agy-overseer/plugin.json': JSON.stringify({ name: 'agy-overseer', version, description: `v${version} test` }, null, 2),
    'dist/agy-overseer/mcp_config.json': JSON.stringify({
      mcpServers: {
        overseer: {
          command: 'node',
          args: [
            '${PLUGIN_ROOT}/runtime/run-mcp.mjs',
            '--plugin-root=${PLUGIN_ROOT}',
            '--plugin-data=${PLUGIN_DATA}',
          ],
          timeoutSeconds: 660,
          tools: {
            overseer_wait: { background: 'always' },
            overseer_submit_wait: { background: 'always' },
          },
        },
      },
    }, null, 2),
    'dist/agy-overseer/rules/AGENTS.md': '# AGY Overseer 协作规则\n\n- 测试桩规则正文\n',
    'dist/agy-overseer/skills/overseer/SKILL.md': '---\nname: overseer\ndescription: 测试用 agy-overseer 操作手册。\n---\n\n# AGY Overseer 操作手册\n\nstub skill\n',
    'dist/agy-overseer/skills/overseer/workers-config.md': '# workers config stub\n',
    'dist/agy-overseer/runtime/run-mcp.mjs': '// stub run-mcp\n',
    'dist/agy-overseer/runtime/run-sidecar.mjs': '// stub run-sidecar\n',
    'dist/agy-overseer/README.md': '# AGY Overseer\n',
    'dist/agy-overseer/LICENSE': 'MIT\n',
    'dist/agy-overseer/NOTICE': 'NOTICE\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    if (rel === omitArtifact) continue;
    const full = path.join(rootDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function writeDesc(userHome, objOrRaw) {
  const dataDir = path.join(userHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  fs.mkdirSync(dataDir, { recursive: true });
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const raw = typeof objOrRaw === 'string' ? objOrRaw : JSON.stringify(objOrRaw);
  fs.writeFileSync(descPath, raw, 'utf8');
  return { dataDir, descPath };
}

function makeJsonResponse(status, bodyObjOrText) {
  const text = typeof bodyObjOrText === 'string' ? bodyObjOrText : JSON.stringify(bodyObjOrText);
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return text;
    },
  };
}

function makeStreamingResponse(status, chunks, { onCancel = () => {} } = {}) {
  let idx = 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            const chunk = chunks[idx++];
            return { done: false, value: typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk };
          },
          async cancel() { onCancel(); },
        };
      },
      async cancel() { onCancel(); },
    },
  };
}

function makeValidInitResp(version = OVERSEER_VERSION) {
  return {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'agy-overseer', version },
    },
  };
}

function makeValidListResp(tools = [...TOOL_DEFS]) {
  return { jsonrpc: '2.0', id: 2, result: { tools } };
}

function createFakeChildFactory({ onFrame, exitOnStdinEnd = true, exitCodeOnEnd = 0, emitExitOnKill = true, stderrText = '' } = {}) {
  const records = [];
  const spawnImpl = (execPath, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    const sentMessages = [];
    const events = [];
    child.kill = () => {
      child.killed = true;
      events.push('kill');
      if (emitExitOnKill) {
        setTimeout(() => {
          events.push('close');
          child.emit('exit', null, 'SIGTERM');
          child.emit('close', null, 'SIGTERM');
        }, 15);
      }
      return true;
    };
    const rec = { execPath, args, options, child, sentMessages, events };
    records.push(rec);
    if (stderrText) queueMicrotask(() => child.stderr.write(stderrText));
    let inBuf = '';
    child.stdin.on('data', (chunk) => {
      inBuf += chunk.toString('utf8');
      let nl = inBuf.indexOf('\n');
      while (nl >= 0) {
        const line = inBuf.slice(0, nl).trim();
        inBuf = inBuf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          sentMessages.push(msg);
          onFrame?.(msg, child, rec);
        }
        nl = inBuf.indexOf('\n');
      }
    });
    child.stdin.on('end', () => {
      events.push('stdin_end');
      if (exitOnStdinEnd) {
        queueMicrotask(() => {
          events.push('exit');
          child.emit('exit', exitCodeOnEnd, null);
          child.emit('close', exitCodeOnEnd, null);
        });
      }
    });
    return child;
  };
  return { spawnImpl, records };
}

test('1. 模块导入零副作用、isDirectCliExecution Windows 大小写不敏感守卫与入口/Worker 拒绝', () => {
  const modHref = pathToFileURL(LIVE_SCRIPT_PATH).href;
  const imported = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(modHref)});`],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');

  let realpathCalls = 0;
  const winModUrl = 'file:///D:/repos/demo-app/scripts/live.mjs';
  assert.equal(
    isDirectCliExecution('d:\\repos\\demo-app\\scripts\\live.mjs', winModUrl, {
      platform: 'win32',
      realpathSync: (p) => { realpathCalls += 1; return p; },
    }),
    true,
  );
  assert.equal(realpathCalls, 0);

  assert.deepEqual(parseReloadArgs(['reload-sidecar'], { env: {} }), { command: 'reload-sidecar' });
  assert.deepEqual(parseReloadArgs(['reload-dev'], { env: {} }), { command: 'reload-dev' });
  for (const badArgv of [[], ['unknown'], ['reload-sidecar', '--force'], ['reload-dev', 'full']]) {
    assert.throws(
      () => parseReloadArgs(badArgv, { env: {} }),
      (err) => err instanceof LiveStageError && err.code === 'USAGE' && err.exitCode === EXIT_CODES.USAGE,
    );
  }
  assert.doesNotThrow(() => parseReloadArgs(['reload-sidecar'], { env: { AGY_OVERSEER_WORKER_ROLE: '   ' } }));
  assert.throws(
    () => parseReloadArgs(['reload-sidecar'], { env: { AGY_OVERSEER_WORKER_ROLE: 'acp' } }),
    (err) => err instanceof LiveStageError && err.code === 'WORKER_CONTEXT' && err.exitCode === EXIT_CODES.WORKER_CONTEXT,
  );
});

test('2. 描述读取守卫（缺失、dataDir 被替换为文件、EACCES、损坏 JSON、字段非法）均零请求', async () => {
  const tmpHome = mkTempDir('agy-live-desc-home-');
  try {
    let fetchCount = 0;
    const noFetch = async () => { fetchCount += 1; throw new Error('不应发出 HTTP 请求'); };

    const rMissingDir = await reloadSidecar({ userHome: tmpHome, fetchImpl: noFetch });
    assert.equal(rMissingDir.ok, false);
    assert.equal(rMissingDir.code, 'SIDECAR_OFFLINE');

    const pluginDataParent = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data');
    fs.mkdirSync(pluginDataParent, { recursive: true });
    const fakeDataFile = path.join(pluginDataParent, 'agy-overseer');
    fs.writeFileSync(fakeDataFile, 'not a dir', 'utf8');
    const rFileDataDir = await reloadSidecar({ userHome: tmpHome, fetchImpl: noFetch });
    assert.equal(rFileDataDir.code, 'IPC_UNTRUSTED');
    fs.unlinkSync(fakeDataFile);

    fs.mkdirSync(fakeDataFile, { recursive: true });
    const rMissingDesc = await reloadSidecar({ userHome: tmpHome, fetchImpl: noFetch });
    assert.equal(rMissingDesc.code, 'SIDECAR_OFFLINE');

    const tokenSentinel = 'SUPER_SECRET_TOKEN_CORRUPT_JSON_999';
    writeDesc(tmpHome, `{"token":"${tokenSentinel}", bad_json`);
    const rCorrupt = await reloadSidecar({ userHome: tmpHome, fetchImpl: noFetch });
    assert.equal(rCorrupt.code, 'IPC_UNTRUSTED');
    assert.equal(rCorrupt.message.includes(tokenSentinel), false);

    for (const bad of [
      { v: 2, pid: 10, port: 41111, instanceId: 'a', token: 't' },
      { v: 1, pid: 0, port: 41111, instanceId: 'a', token: 't' },
      { v: 1, pid: 10, port: 65536, instanceId: 'a', token: 't' },
      { v: 1, pid: 10, port: 41111, instanceId: 'a\r\nEvil: 1', token: 't' },
      { v: 1, pid: 10, port: 41111, instanceId: 'a', token: 'tok with space' },
    ]) {
      assert.throws(() => parseDescriptor(JSON.stringify(bad)), (e) => e instanceof LiveStageError && e.code === 'IPC_UNTRUSTED');
    }
    assert.equal(fetchCount, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('3. decodeReloadReply 与 reloadSidecar 提交/轮换/离线懒起/流超限/超时矩阵', async () => {
  const tmpHome = mkTempDir('agy-live-rotate-home-');
  try {
    const descA = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, port: 42001, instanceId: 'inst-A' };
    const descB = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, port: 42002, instanceId: 'inst-B' };

    assert.equal(decodeReloadReply(202, { draining: true, instanceId: 'inst-A' }, 'inst-A').ok, true);
    assert.equal(decodeReloadReply(202, { draining: true, instanceId: 'inst-OTHER' }, 'inst-A').reloadState, 'unknown');
    assert.equal(decodeReloadReply(409, { ok: false, error: { code: 'BUSY', message: 'x', next: 'refresh' } }, 'inst-A').code, 'BUSY');
    assert.equal(decodeReloadReply(409, { ok: false, error: { code: 'STALE_CONTROL', message: 'x', next: 'refresh' } }, 'inst-A').code, 'STALE_CONTROL');
    assert.equal(decodeReloadReply(409, { ok: false, error: { code: 'UNKNOWN_X', message: 'BUSY', next: 'none' } }, 'inst-A').code, 'SIDECAR_PROTOCOL');
    assert.equal(decodeReloadReply(302, '', 'inst-A').code, 'SIDECAR_PROTOCOL');

    // allowInitialOffline: 无描述文件视为空闲离线待懒起
    const rInitOff = await reloadSidecar({
      userHome: tmpHome,
      allowInitialOffline: true,
      fetchImpl: async () => { throw new Error('离线时不应发出 HTTP 请求'); },
    });
    assert.equal(rInitOff.ok, true);
    assert.equal(rInitOff.reloadState, 'offline_idle');
    assert.equal(rInitOff.offlinePendingLazyStart, true);

    // allowInitialOffline: 磁盘残留死描述文件（ECONNREFUSED）同样视为空闲离线待懒起
    writeDesc(tmpHome, descA);
    const deadFetch = async () => {
      const err = new TypeError('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    };
    const rStaleOff = await reloadSidecar({
      userHome: tmpHome,
      allowInitialOffline: true,
      fetchImpl: deadFetch,
    });
    assert.equal(rStaleOff.ok, true);
    assert.equal(rStaleOff.reloadState, 'offline_idle');
    assert.equal(rStaleOff.offlinePendingLazyStart, true);
    const vStaleOff = await verifySidecar({
      userHome: tmpHome,
      allowOffline: true,
      fetchImpl: deadFetch,
    });
    assert.equal(vStaleOff.ok, true);
    assert.equal(vStaleOff.offline, true);

    // 流式响应体超 64 KiB 自动取消流
    writeDesc(tmpHome, descA);
    let streamCanceled = false;
    const rOversized = await reloadSidecar({
      userHome: tmpHome,
      fetchImpl: async () => makeStreamingResponse(202, ['a'.repeat(40_000), 'b'.repeat(40_000)], {
        onCancel: () => { streamCanceled = true; },
      }),
    });
    assert.equal(streamCanceled, true);
    assert.equal(rOversized.code, 'SIDECAR_PROTOCOL');

    // 正常轮换 A -> ENOENT -> B（v3.0 ipcMajor: 3）
    const { descPath } = writeDesc(tmpHome, descA);
    let pollStep = 0;
    let clock = 0;
    const rRotated = await reloadSidecar({
      userHome: tmpHome,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
        pollStep += 1;
        if (pollStep === 1) fs.unlinkSync(descPath);
        else if (pollStep === 2) writeDesc(tmpHome, descB);
      },
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/admin/reload')) {
          return makeJsonResponse(202, { draining: true, instanceId: 'inst-A' });
        }
        return makeJsonResponse(200, {
          ok: true,
          ipcMajor: IPC_MAJOR,
          features: [...IPC_FEATURES],
          version: OVERSEER_VERSION,
          instanceId: 'inst-B',
          port: 42002,
          ready: true,
          draining: false,
          activeRuns: 0,
          activeCases: 0,
          waitingCases: 0,
        });
      },
    });
    assert.equal(rRotated.ok, true);
    assert.equal(rRotated.instanceId, 'inst-B');

    // allowOfflineAfterDrain: 202 后描述文件撤除即视为成功排空离线待懒起
    writeDesc(tmpHome, descA);
    clock = 0;
    const rDrainOff = await reloadSidecar({
      userHome: tmpHome,
      allowOfflineAfterDrain: true,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (fs.existsSync(descPath)) fs.unlinkSync(descPath);
      },
      fetchImpl: async () => makeJsonResponse(202, { draining: true, instanceId: 'inst-A' }),
    });
    assert.equal(rDrainOff.ok, true);
    assert.equal(rDrainOff.reloadState, 'drained_offline');
    assert.equal(rDrainOff.offlinePendingLazyStart, true);

    const h = await readHealth(descB, {
      fetchImpl: async () => makeJsonResponse(200, {
        ok: true,
        ipcMajor: IPC_MAJOR,
        features: [...IPC_FEATURES],
        version: OVERSEER_VERSION,
        instanceId: 'inst-B',
        port: 42002,
        ready: true,
        draining: false,
        activeRuns: 0,
        activeCases: 0,
        waitingCases: 0,
      }),
    });
    assert.equal(h.ok, true);
    assert.equal(h.health.ready, true);
    assert.equal(h.health.ipcMajor, IPC_MAJOR);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('4. reload-dev 七阶段编排、逐阶段早停与全量 10 工具 checkMcpContract / probeInstalledMcp（v3.0 L2 懒起语义）', async () => {
  const tmpHome = mkTempDir('agy-live-pipeline-home-');
  const tmpRepo = mkTempDir('agy-live-pipeline-repo-');
  try {
    makeFakeRepo(tmpRepo);
    const descA = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, port: 41001, instanceId: 'inst-A' };
    const descB = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, port: 41002, instanceId: 'inst-B' };
    writeDesc(tmpHome, descA);

    assert.equal(EXPECTED_MCP_TOOLS.length, 10);
    assert.equal(EXPECTED_MCP_TOOLS.includes('overseer_case'), true);
    assert.equal(EXPECTED_MCP_TOOLS.includes('overseer_salon'), false);
    const contractOk = checkMcpContract(makeValidInitResp(), makeValidListResp());
    assert.equal(contractOk.ok, true);
    assert.equal(contractOk.tools.length, 10);
    assert.throws(
      () => checkMcpContract(makeValidInitResp(), makeValidListResp(TOOL_DEFS.slice(0, 4))),
      (err) => err instanceof LiveStageError && err.code === 'MCP_CONTRACT',
    );

    // 完整 7 阶段成功（v3.0 ipcMajor: 3）
    let clock = 1000;
    const { spawnImpl } = createFakeChildFactory({
      onFrame(msg, child) {
        if (msg.method === 'initialize') child.stdout.write(`${JSON.stringify(makeValidInitResp())}\n`);
        else if (msg.method === 'tools/list') child.stdout.write(`${JSON.stringify(makeValidListResp())}\n`);
      },
    });
    const okRes = await runReload('reload-dev', {
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
      userHome: tmpHome,
      repoRoot: tmpRepo,
      spawnImpl,
      nowMs: () => clock,
      sleep: async (ms) => { clock += ms; writeDesc(tmpHome, descB); },
      fetchImpl: async (url) => {
        if (url.includes('RefreshMcpServers')) return makeJsonResponse(200, {});
        if (url.endsWith('/v1/admin/reload')) return makeJsonResponse(202, { draining: true, instanceId: 'inst-A' });
        return makeJsonResponse(200, {
          ok: true,
          ipcMajor: IPC_MAJOR,
          features: [...IPC_FEATURES],
          version: OVERSEER_VERSION,
          instanceId: 'inst-B',
          port: 41002,
          ready: true,
          draining: false,
          activeRuns: 0,
          activeCases: 0,
          waitingCases: 0,
        });
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.stages.length, 7);
    const diag = formatDiagnostic(okRes);
    assert.equal(JSON.parse(diag.jsonLine).hostContract, 'unverified');
    assert.ok(diag.summaryText.includes('成功'));

    // 初始离线场景：reload-dev 支持按需懒起 L2 语义（reload-sidecar offline_idle + verify-sidecar allowOffline）
    const tmpOffHome = mkTempDir('agy-live-pipeline-off-home-');
    try {
      const offRes = await runReload('reload-dev', {
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
        userHome: tmpOffHome,
        repoRoot: tmpRepo,
        spawnImpl,
        fetchImpl: async (url) => {
          if (url.includes('RefreshMcpServers')) return makeJsonResponse(200, {});
          throw new Error('离线时不应请求 Sidecar');
        },
      });
      assert.equal(offRes.ok, true);
      assert.equal(offRes.reload, 'offline_idle');
      assert.equal(offRes.stages.length, 7);
    } finally {
      fs.rmSync(tmpOffHome, { recursive: true, force: true });
    }

    // 首阶段缺件早停
    const badRepo = mkTempDir('agy-live-bad-repo-');
    try {
      makeFakeRepo(badRepo, { omitArtifact: 'dist/agy-overseer/dist/board.html' });
      const earlyStop = await runReload('reload-dev', { env: {}, userHome: tmpHome, repoRoot: badRepo });
      assert.equal(earlyStop.ok, false);
      assert.equal(earlyStop.stages[0].code, 'BUILD_NOT_READY');
      assert.equal(earlyStop.stages[1].status, 'skipped');
    } finally {
      fs.rmSync(badRepo, { recursive: true, force: true });
    }

    // 独立验证 checkBuild / installPlugin / verifyInstall / verifySidecar / refreshMcp / probeInstalledMcp / uninstallPlugin
    assert.equal(checkBuild({ repoRoot: tmpRepo }).ok, true);
    const inst = installPlugin({ repoRoot: tmpRepo, userHome: tmpHome });
    assert.equal(inst.installed, true);
    const l1 = verifyInstall({ repoRoot: tmpRepo, userHome: tmpHome });
    assert.equal(l1.ok, true);
    const l2 = await verifySidecar({
      userHome: tmpHome,
      fetchImpl: async () => makeJsonResponse(200, {
        ok: true,
        ipcMajor: IPC_MAJOR,
        features: [...IPC_FEATURES],
        version: OVERSEER_VERSION,
        instanceId: 'inst-B',
        port: 41002,
        ready: true,
        draining: false,
        activeRuns: 0,
        activeCases: 0,
        waitingCases: 0,
      }),
    });
    assert.equal(l2.ok, true);
    assert.equal(l2.ipcMajor, IPC_MAJOR);
    const ref = await refreshMcp({
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
      fetchImpl: async () => makeJsonResponse(200, {}),
    });
    assert.equal(ref.ok, true);
    const l3 = await probeInstalledMcp({ installedDirOverride: l1.installedDir, env: {}, spawnImpl });
    assert.equal(l3.ok, true);
    assert.equal(l3.tools.length, 10);
    const descRead = readTrustedDescriptor({ userHome: tmpHome });
    assert.equal(descRead.ok, true);
    assert.equal(uninstallPlugin({ userHome: tmpHome }).uninstalled, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('5. buildWorkspaceUri 编码、assertInside 越界拒绝与退役目录拦截', () => {
  const uri = buildWorkspaceUri('W:\\dev\\中文 空格\\repo');
  assert.ok(uri.startsWith('file:///'));
  assert.ok(uri.includes('%20'));
  assert.throws(() => assertInside('W:\\outside', 'W:\\inside', 'test'), LiveStageError);

  const tmpRepo = mkTempDir('agy-live-retired-repo-');
  const tmpHome = mkTempDir('agy-live-retired-home-');
  try {
    makeFakeRepo(tmpRepo);
    fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'subagents'), { recursive: true });
    assert.throws(() => checkBuild({ repoRoot: tmpRepo }), (e) => e instanceof LiveStageError && e.code === 'BUILD_NOT_READY');
    assert.throws(() => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }), (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED');
    fs.rmSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'subagents'), { recursive: true, force: true });
    fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'sidecars'), { recursive: true });
    assert.throws(() => checkBuild({ repoRoot: tmpRepo }), (e) => e instanceof LiveStageError && e.code === 'BUILD_NOT_READY');
    assert.throws(() => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }), (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('6. scripts/live.mjs 核心导出子集与 scripts/lib/*.mjs 动态分层 DAG 无环守卫', async () => {
  const liveMod = await import(pathToFileURL(LIVE_SCRIPT_PATH).href);
  const requiredCoreExports = [
    'EXIT_CODES',
    'LiveStageError',
    'isDirectCliExecution',
    'parseReloadArgs',
    'parseDescriptor',
    'decodeReloadReply',
    'checkMcpContract',
    'readTrustedDescriptor',
    'readHealth',
    'reloadSidecar',
    'checkBuild',
    'installPlugin',
    'refreshMcp',
    'verifyInstall',
    'verifySidecar',
    'probeInstalledMcp',
    'runReload',
    'formatDiagnostic',
    'buildWorkspaceUri',
    'uninstallPlugin',
  ];
  for (const exportName of requiredCoreExports) {
    assert.equal(Object.hasOwn(liveMod, exportName), true, `scripts/live.mjs 缺少核心契约导出：${exportName}`);
  }
  assert.equal(Object.hasOwn(liveMod, 'cmdConfigurePolicy'), false, 'v3.0 已移除 cmdConfigurePolicy');

  const libDir = path.join(REPO_ROOT, 'scripts', 'lib');
  const libFiles = fs.readdirSync(libDir).filter((f) => f.endsWith('.mjs'));
  const graph = new Map();
  for (const file of libFiles) {
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    const deps = [];
    for (const m of src.matchAll(/from\s+['"]\.\/([^'"]+\.mjs)['"]/g)) {
      deps.push(m[1]);
    }
    graph.set(file, deps);
  }
  const visiting = new Set();
  const visited = new Set();
  const dfs = (node) => {
    assert.equal(visiting.has(node), false, `scripts/lib 存在循环依赖：${node}`);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) ?? []) dfs(dep);
    visiting.delete(node);
    visited.add(node);
  };
  for (const file of libFiles) dfs(file);
});

test('7. v4/v3 描述代际识别与 workers-ctl hermes-acp 只读检查/探测适配', async () => {
  const { isV4Descriptor, isV3Descriptor, isLegacyDescriptor } = await import('../../scripts/lib/sidecar-control.mjs');
  const { cmdWorkersList, cmdWorkersProbe } = await import('../../scripts/lib/workers-ctl.mjs');

  const v4Desc = { ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'i4', port: 42004 };
  const v3Desc = { ipcMajor: 3, features: ['workspace_v3'], version: '2.6.0', instanceId: 'i3', port: 42003 };
  assert.equal(isV4Descriptor(v4Desc), true);
  assert.equal(isV3Descriptor(v4Desc), false);
  assert.equal(isV3Descriptor(v3Desc), true);
  assert.equal(isLegacyDescriptor(v3Desc), true);

  const tmpHome = mkTempDir('agy-live-workers-v2-');
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'workers.json'),
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      presets: [
        { id: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'case', inlinePeer: false },
      ],
    }),
    'utf8',
  );

  const origWrite = process.stdout.write.bind(process.stdout);
  const origExitCode = process.exitCode;
  const captured = [];
  process.stdout.write = (chunk) => { captured.push(String(chunk)); return true; };
  try {
    let listHandshakeArg = undefined;
    await cmdWorkersList({
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
      probeHermesFn: async (opts) => {
        listHandshakeArg = opts?.handshake;
        return { available: false, reason: 'executable_not_found' };
      },
    });
    assert.notEqual(listHandshakeArg, true, 'cmdWorkersList 不得触发 ACP 握手');
    const listOut = JSON.parse(captured.join(''));
    assert.equal(listOut.ok, true);
    assert.equal(listOut.schemaVersion, 2);
    assert.equal(listOut.hermesAvailable, false);
    assert.ok(listOut.workers.some((w) => w.id === 'custom-hermes' && w.adapter === 'hermes-acp'));

    captured.length = 0;
    let hermesProbed = false;
    let probeHandshakeArg = undefined;
    await cmdWorkersProbe(['--id', 'custom-hermes'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
      probeHermesFn: async (opts) => {
        hermesProbed = true;
        probeHandshakeArg = opts?.handshake;
        return { ok: false, available: false, reason: 'executable_not_found', cleanupOk: true };
      },
      probeFn: async () => { throw new Error('不应路由到 ACP 探针'); },
    });
    assert.equal(hermesProbed, true);
    assert.equal(probeHandshakeArg, true, 'cmdWorkersProbe 必须透传 handshake: true');
    const probeOut = JSON.parse(captured.join(''));
    assert.equal(probeOut.ok, false);
    assert.equal(probeOut.results[0].id, 'custom-hermes');
    assert.equal(probeOut.results[0].reason, 'executable_not_found');

    // cmdConfigureWorkers 透传 adapter / memoryScope / inlinePeer 给 set 与 add
    const { cmdConfigureWorkers } = await import('../../scripts/lib/workers-ctl.mjs');
    const workersFile = path.join(dataDir, 'workers.json');
    captured.length = 0;
    await cmdConfigureWorkers(['set', 'worker', '--no-inline-peer', '--memory-scope=case'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterSet = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    assert.equal(afterSet.schemaVersion, 2);
    assert.equal(afterSet.slots.worker.inlinePeer, false);
    assert.equal(afterSet.slots.worker.memoryScope, 'case');

    captured.length = 0;
    await cmdConfigureWorkers(['add', 'custom-h2', '--adapter', 'hermes-acp', '--memory-scope', 'project', '--inline-peer'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterAdd = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    const added = afterAdd.presets.find((p) => p.id === 'custom-h2');
    assert.ok(added);
    assert.equal(added.adapter, 'hermes-acp');
    assert.equal(added.memoryScope, 'project');
    assert.equal(added.inlinePeer, true);

    captured.length = 0;
    await cmdConfigureWorkers(['set', 'worker', '--clear-inline-peer', '--clear-memory-scope'], {
      env: { USERPROFILE: tmpHome, HOME: tmpHome },
    });
    const afterClear = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    assert.equal(afterClear.slots?.worker, undefined);
  } finally {
    process.stdout.write = origWrite;
    process.exitCode = origExitCode;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('8. sidecar-logs 输出经 redactSensitiveText 脱敏并将用户主目录前缀折叠为 %USERPROFILE%', () => {
  const tmpHome = mkTempDir('agy-live-sidecar-logs-');
  const fakeSecretBearer = 'Bearer tok_secret_live_1234567890';
  const fakeSkKey = 'sk-proj_test1234567890abcdef';
  const fakeAizaKey = 'AIzaSyTest1234567890abcdef1234';
  const fakeCsrf = 'csrf_secret_token_987654';
  const fakeApiKey = 'super_secret_api_val';

  try {
    const diagDir = path.join(tmpHome, '.agy-overseer');
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'sidecar_data', 'agy-overseer-run', 'logs');
    fs.mkdirSync(diagDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const fwdHome = tmpHome.replace(/\\/g, '/');
    const fakePlainApiKey = 'plain_json_api_key_val';
    const fakePlainPassword = 'plain json secret pass';
    const fakePlainCsrf = 'plain_json_csrf_val';
    const fakePlainAuth = 'Basic dXNlcjpwYXNzX3NlY3JldA==';
    const fakePlainNestedSecret = 'nested_object_secret_val';
    const fakePlainArraySecret = 'array_secret_item_val';
    const fakePlainOpenAiKey = 'plain_openai_env_val';
    const fakeEscapedSecret = 'escaped_json_secret_val';
    const fakeBoundarySecret = 'boundary_secret_'.padEnd(95, 'x');

    fs.writeFileSync(
      path.join(diagDir, 'bootstrap-diag.json'),
      JSON.stringify({
        homeWin: path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
        homePosix: `${fwdHome}/workspace/demo`,
        homeUpper: `${tmpHome.toUpperCase()}\\nested\\file.json`,
        authHeader: fakeSecretBearer,
        api_key: fakePlainApiKey,
        password: fakePlainPassword,
        ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
        authorization: fakePlainAuth,
        secret: { raw: fakePlainNestedSecret },
        csrfToken: [fakePlainArraySecret],
        has_secret: false,
        empty_password: '',
        env: {
          ANTIGRAVITY_CSRF_TOKEN: fakeCsrf,
          OPENAI_API_KEY: fakePlainOpenAiKey,
          HOME_PATH: path.join(tmpHome, 'workspace'),
        },
        nested: [
          `ANTIGRAVITY_CSRF_TOKEN=${fakeCsrf}`,
          `api_key=${fakeApiKey}`,
          `key=${fakeSkKey}`,
          `google=${fakeAizaKey}`,
        ],
      }),
      'utf8',
    );

    const fakeTimestampObjSecret = 'ts_prefixed_object_secret_val';
    const fakeTimestampArrSecret = 'ts_prefixed_array_secret_val';
    const fakeMultilineObjSecret = 'multiline_trailing_nl_obj_secret';
    const fakeMultilineArrSecret = 'multiline_trailing_nl_arr_secret';
    const fakeNestedMsgSecret = 'nested_msg_object_secret_val';
    const fakeDirectAssignObjSecret = 'direct_assign_obj_secret_val';
    const fakeDirectAssignArrSecret = 'direct_assign_arr_secret_val';
    const fakeTruncatedObjSecret = 'truncated_outer_obj_secret_val';
    const fakeTruncatedArrSecret = 'truncated_outer_arr_secret_val';
    const fakeDuplicateKeySecret = 'duplicate_key_leaked_secret_val';
    const fakeEscapedArrFirst = 'escaped_standalone_arr_first';
    const fakeEscapedArrSecond = 'escaped_standalone_arr_second';
    const fakeEscapedNestedObjSecret = 'escaped_standalone_nested_obj_secret';
    const fakeEscapedNestedObjItem = 'escaped_standalone_nested_obj_item';

    const logBody = [
      'start',
      `boot dir=${path.join(tmpHome, '.agy-overseer')}`,
      `uri=file:///${fwdHome}/.gemini/antigravity/plugin_data/agy-overseer`,
      `auth=${fakeSecretBearer}`,
      'Authorization: raw_auth_header_val',
      `Authorization: ${fakePlainAuth}`,
      `ANTIGRAVITY_CSRF_TOKEN=${fakeCsrf}`,
      `OPENAI_API_KEY=${fakePlainOpenAiKey}`,
      `token=${fakeSkKey} google=${fakeAizaKey} password=my_secret_pwd`,
      JSON.stringify({
        level: 'info',
        api_key: fakePlainApiKey,
        password: fakePlainPassword,
        ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
        nested: { secret: { raw: fakePlainNestedSecret } },
        cwd: path.join(tmpHome, 'repo'),
      }),
      `2026-01-01T12:00:00Z INFO ${JSON.stringify({
        secret: { raw: fakeTimestampObjSecret },
        csrfToken: [fakeTimestampArrSecret],
        cwd: path.join(tmpHome, 'ts-repo'),
      })}`,
      `2026-01-01 INFO payload=${JSON.stringify({
        api_key: fakePlainApiKey,
        ANTIGRAVITY_CSRF_TOKEN: fakePlainCsrf,
        msg: JSON.stringify({ api_key: fakeEscapedSecret, secret: { raw: fakeNestedMsgSecret } }),
      })}`,
      `INFO payload=${JSON.stringify(JSON.stringify({
        csrfToken: [fakeEscapedArrFirst, fakeEscapedArrSecond],
      }))}`,
      `INFO payload=${JSON.stringify(JSON.stringify({
        nested: { secret: { raw: fakeEscapedNestedObjSecret, items: [fakeEscapedNestedObjItem] } },
        cwd: path.join(tmpHome, 'escaped-repo'),
      }))}`,
      `inspect={ api_key: '${fakePlainApiKey}', 'password': '${fakePlainPassword}' }`,
      `truncated="api_key": "${fakePlainApiKey}`,
    ].join('\n');
    fs.writeFileSync(path.join(logsDir, '2026-01-01.log'), logBody, 'utf8');

    // 边界回归：4105 字符日志（9 字符前缀 `password=` + 95 字符凭据 + 4001 字符可压缩 Bearer 行，先截 4096 会切掉前缀并把 95 字符凭据保留进尾部）
    const compressiblePadding = (`Bearer ${'z'.repeat(100)}\n`).repeat(37); // 37 * 108 = 3996
    const boundaryLog = `password=${fakeBoundarySecret}\n${compressiblePadding}tail`; // 9 + 95 + 1 + 3996 + 4 = 4105
    assert.equal(boundaryLog.length, 4105);
    fs.writeFileSync(path.join(logsDir, '2026-01-02-boundary.log'), boundaryLog, 'utf8');

    // 结构化多行 JSON 日志回归：带末尾换行与带时间戳前缀的多行 JSON 均须走结构化脱敏路径
    const multilineStructuredLog = `${JSON.stringify({
      level: 'error',
      secret: { raw: fakeMultilineObjSecret },
      csrfToken: [fakeMultilineArrSecret],
      cwd: path.join(tmpHome, 'multiline-repo'),
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(logsDir, '2026-01-03-structured.log'), multilineStructuredLog, 'utf8');

    // 1) 直接调用 collectSidecarLogs 验证结构化结果与脱敏
    const res = collectSidecarLogs({ userHome: tmpHome });
    assert.equal(res.diagFileExists, true);
    assert.equal(res.diag.homeWin, '%USERPROFILE%\\.gemini\\config\\plugins\\agy-overseer');
    assert.equal(res.diag.homePosix, '%USERPROFILE%/workspace/demo');
    assert.equal(res.diag.homeUpper, '%USERPROFILE%\\nested\\file.json');
    assert.equal(res.diag.authHeader, 'Bearer [REDACTED]');
    assert.equal(res.diag.api_key, '[REDACTED]');
    assert.equal(res.diag.password, '[REDACTED]');
    assert.equal(res.diag.ANTIGRAVITY_CSRF_TOKEN, '[REDACTED]');
    assert.equal(res.diag.authorization, '[REDACTED]');
    assert.equal(res.diag.secret, '[REDACTED]');
    assert.equal(res.diag.csrfToken, '[REDACTED]');
    assert.equal(res.diag.has_secret, false);
    assert.equal(res.diag.empty_password, '');
    assert.equal(res.diag.env.ANTIGRAVITY_CSRF_TOKEN, '[REDACTED]');
    assert.equal(res.diag.env.OPENAI_API_KEY, '[REDACTED]');
    assert.equal(res.diag.env.HOME_PATH, '%USERPROFILE%\\workspace');
    assert.deepEqual(res.diag.nested, [
      'ANTIGRAVITY_CSRF_TOKEN=[REDACTED]',
      'api_key=[REDACTED]',
      'key=[REDACTED_KEY]',
      'google=[REDACTED_KEY]',
    ]);

    assert.equal(res.sidecarDirs.length, 1);
    assert.equal(
      res.sidecarDirs[0].path,
      '%USERPROFILE%\\.gemini\\antigravity\\sidecar_data\\agy-overseer-run',
    );
    assert.equal(res.sidecarDirs[0].logFiles.length, 3);
    const tail = res.sidecarDirs[0].logFiles[0].tail;
    assert.ok(tail.includes('boot dir=%USERPROFILE%\\.agy-overseer'));
    assert.ok(tail.includes('uri=file:///%USERPROFILE%/.gemini/antigravity/plugin_data/agy-overseer'));
    assert.ok(tail.includes('Bearer [REDACTED]'));
    assert.ok(tail.includes('Authorization: [REDACTED]'));
    assert.ok(tail.includes('ANTIGRAVITY_CSRF_TOKEN=[REDACTED]'));
    assert.ok(tail.includes('OPENAI_API_KEY=[REDACTED]'));
    assert.ok(tail.includes('[REDACTED_KEY]'));
    assert.ok(tail.includes('password=[REDACTED]'));
    assert.ok(tail.includes('"api_key":"[REDACTED]"'));
    assert.ok(tail.includes('"ANTIGRAVITY_CSRF_TOKEN":"[REDACTED]"'));
    assert.ok(tail.includes('"secret":"[REDACTED]"'));
    assert.ok(tail.includes('2026-01-01T12:00:00Z INFO {"secret":"[REDACTED]","csrfToken":"[REDACTED]","cwd":"%USERPROFILE%\\\\ts-repo"}'));
    assert.ok(tail.includes('INFO payload="{\\"csrfToken\\":\\"[REDACTED]\\"}"'));
    assert.ok(tail.includes('INFO payload="{\\"nested\\":{\\"secret\\":\\"[REDACTED]\\"},\\"cwd\\":\\"%USERPROFILE%\\\\\\\\escaped-repo\\"}"'));

    const boundaryTail = res.sidecarDirs[0].logFiles[1].tail;
    assert.ok(boundaryTail.length <= 2000);
    assert.ok(boundaryTail.includes('password=[REDACTED]'));
    assert.equal(boundaryTail.includes(fakeBoundarySecret), false);
    assert.equal(boundaryTail.includes('boundary_secret_'), false);

    const structuredTail = res.sidecarDirs[0].logFiles[2].tail;
    const parsedStructuredTail = JSON.parse(structuredTail);
    assert.equal(parsedStructuredTail.secret, '[REDACTED]');
    assert.equal(parsedStructuredTail.csrfToken, '[REDACTED]');
    assert.equal(parsedStructuredTail.cwd, '%USERPROFILE%\\multiline-repo');

    const serialized = JSON.stringify(res);
    for (const forbidden of [
      tmpHome,
      fwdHome,
      'tok_secret_live_1234567890',
      'raw_auth_header_val',
      fakeSkKey,
      fakeAizaKey,
      fakeCsrf,
      fakeApiKey,
      'my_secret_pwd',
      fakePlainApiKey,
      fakePlainPassword,
      fakePlainCsrf,
      'dXNlcjpwYXNzX3NlY3JldA==',
      fakePlainNestedSecret,
      fakePlainArraySecret,
      fakePlainOpenAiKey,
      fakeEscapedSecret,
      fakeBoundarySecret,
      'boundary_secret_',
      fakeTimestampObjSecret,
      fakeTimestampArrSecret,
      fakeMultilineObjSecret,
      fakeMultilineArrSecret,
      fakeNestedMsgSecret,
      fakeEscapedArrFirst,
      fakeEscapedArrSecond,
      fakeEscapedNestedObjSecret,
      fakeEscapedNestedObjItem,
    ]) {
      assert.equal(
        serialized.toLowerCase().includes(forbidden.toLowerCase()),
        false,
        `sidecar-logs 输出不得泄露敏感文本或用户主目录：${forbidden}`,
      );
    }

    // 1b) 直接验证多行嵌入、敏感键直接赋值对象/数组、截断外层 JSON 与重复键场景
    const prefixedMultiline = `2026-01-01 INFO dump:\n${JSON.stringify({
      secret: { raw: fakeMultilineObjSecret },
      csrfToken: [fakeMultilineArrSecret],
    }, null, 2)}\n2026-01-01 INFO done\n`;
    const sanitizedPrefixedMultiline = sanitizeSidecarLogText(prefixedMultiline, tmpHome);
    assert.equal(sanitizedPrefixedMultiline.includes(fakeMultilineObjSecret), false);
    assert.equal(sanitizedPrefixedMultiline.includes(fakeMultilineArrSecret), false);
    assert.ok(sanitizedPrefixedMultiline.includes('"secret": "[REDACTED]"'));
    assert.ok(sanitizedPrefixedMultiline.includes('"csrfToken": "[REDACTED]"'));
    assert.ok(sanitizedPrefixedMultiline.includes('2026-01-01 INFO done'));

    const directAssign = `2026-01-01 INFO secret={"raw":"${fakeDirectAssignObjSecret}"} csrfToken=["${fakeDirectAssignArrSecret}"]`;
    const sanitizedDirectAssign = sanitizeSidecarLogText(directAssign, tmpHome);
    assert.equal(sanitizedDirectAssign, '2026-01-01 INFO secret=[REDACTED] csrfToken=[REDACTED]');

    const truncatedOuter = `2026-01-01 INFO {"ok":true,"secret":{"raw":"${fakeTruncatedObjSecret}"},"csrfToken":["${fakeTruncatedArrSecret}"]`;
    const sanitizedTruncatedOuter = sanitizeSidecarLogText(truncatedOuter, tmpHome);
    assert.equal(sanitizedTruncatedOuter.includes(fakeTruncatedObjSecret), false);
    assert.equal(sanitizedTruncatedOuter.includes(fakeTruncatedArrSecret), false);
    assert.ok(sanitizedTruncatedOuter.includes('"secret":"[REDACTED]"'));
    assert.ok(sanitizedTruncatedOuter.includes('"csrfToken":"[REDACTED]"'));

    const dupKeyJson = `2026-01-01 INFO {"secret":"${fakeDuplicateKeySecret}","secret":false}`;
    const sanitizedDupKey = sanitizeSidecarLogText(dupKeyJson, tmpHome);
    assert.equal(sanitizedDupKey.includes(fakeDuplicateKeySecret), false);
    assert.equal(sanitizedDupKey, '2026-01-01 INFO {"secret":false}');

    // 1c) 带前缀独立转义 JSON 字符串（数组、嵌套对象、前序敏感键赋值、二次转义与截断外层共存）
    assert.equal(
      sanitizeSidecarLogText('INFO payload="{\\"csrfToken\\":[\\"FIRST\\",\\"SECOND\\"]}"', tmpHome),
      'INFO payload="{\\"csrfToken\\":\\"[REDACTED]\\"}"',
    );
    assert.equal(
      sanitizeSidecarLogText(
        'INFO items="[{\\"csrfToken\\":[\\"A1\\",\\"A2\\"]},{\\"nested\\":{\\"secret\\":{\\"raw\\":\\"S1\\",\\"extra\\":[\\"S2\\"]}}}]"',
        tmpHome,
      ),
      'INFO items="[{\\"csrfToken\\":\\"[REDACTED]\\"},{\\"nested\\":{\\"secret\\":\\"[REDACTED]\\"}}]"',
    );
    assert.equal(
      sanitizeSidecarLogText(
        'INFO secret="{\\"raw\\":\\"K1\\",\\"more\\":[\\"K2\\"]}" "csrfToken": "[\\"C1\\",\\"C2\\"]"',
        tmpHome,
      ),
      'INFO secret="[REDACTED]" "csrfToken": "[REDACTED]"',
    );
    assert.equal(
      sanitizeSidecarLogText(
        `INFO payload=${JSON.stringify(JSON.stringify({ msg: JSON.stringify({ csrfToken: ['D1', 'D2'] }) }))}`,
        tmpHome,
      ),
      `INFO payload=${JSON.stringify(JSON.stringify({ msg: JSON.stringify({ csrfToken: '[REDACTED]' }) }))}`,
    );
    assert.equal(
      sanitizeSidecarLogText('INFO err="upstream: {\\"csrfToken\\":[\\"P1\\",\\"P2\\"]}"', tmpHome),
      'INFO err="upstream: {\\"csrfToken\\":\\"[REDACTED]\\"}"',
    );
    assert.equal(
      sanitizeSidecarLogText(
        '2026-01-01 INFO {"ok":true,"payload":"{\\"csrfToken\\":[\\"T1\\",\\"T2\\"]}","secret":{"raw":"T3"}',
        tmpHome,
      ),
      '2026-01-01 INFO {"ok":true,"payload":"{\\"csrfToken\\":\\"[REDACTED]\\"}","secret":"[REDACTED]"',
    );

    // 2) 前缀边界与百分号编码 URI 折叠（含空格与中文用户名，且不误伤同名/标点扩展兄弟目录）
    const siblingPath = `${tmpHome}2\\keep.txt`;
    assert.equal(sanitizeSidecarLogText(siblingPath, tmpHome), siblingPath);

    const spaceHome = path.join(tmpHome, 'Alice Smith');
    const spaceUri = buildWorkspaceUri(path.join(spaceHome, 'repo'));
    assert.ok(spaceUri.includes('Alice%20Smith'));
    assert.equal(sanitizeSidecarLogText(spaceUri, spaceHome), 'file:///%USERPROFILE%/repo');
    assert.equal(
      sanitizeSidecarLogText(spaceUri.replace(/^file:\/\/\/([A-Za-z]):/, 'file:///$1%3a'), spaceHome),
      'file:///%USERPROFILE%/repo',
    );
    assert.equal(
      sanitizeSidecarLogText(encodeURIComponent(path.join(spaceHome, 'repo')), spaceHome),
      '%USERPROFILE%%5Crepo',
    );
    const spaceSiblingUri = buildWorkspaceUri(path.join(`${spaceHome}2`, 'keep.txt'));
    assert.equal(sanitizeSidecarLogText(spaceSiblingUri, spaceHome), spaceSiblingUri);
    const spaceWordSiblingUri = buildWorkspaceUri(path.join(`${spaceHome} Jr`, 'keep.txt'));
    assert.equal(sanitizeSidecarLogText(spaceWordSiblingUri, spaceHome), spaceWordSiblingUri);

    const cjkHome = path.join(tmpHome, '测试 用户');
    const cjkHomeUri = buildWorkspaceUri(cjkHome);
    const cjkUri = buildWorkspaceUri(path.join(cjkHome, '工作区'));
    assert.ok(cjkUri.includes('%E6%B5%8B%E8%AF%95%20%E7%94%A8%E6%88%B7'));
    assert.equal(
      sanitizeSidecarLogText(cjkUri, cjkHome),
      'file:///%USERPROFILE%/%E5%B7%A5%E4%BD%9C%E5%8C%BA',
    );
    assert.equal(
      sanitizeSidecarLogText(cjkUri.toLowerCase(), cjkHome),
      'file:///%USERPROFILE%/%e5%b7%a5%e4%bd%9c%e5%8c%ba',
    );
    for (const suffix of ['甲', ', Jr', ';2', '&Co', "'s", ')2', ',', ';']) {
      const siblingUri = buildWorkspaceUri(path.join(`${cjkHome}${suffix}`, 'repo'));
      assert.equal(
        sanitizeSidecarLogText(siblingUri, cjkHome),
        siblingUri,
        `不得误伤兄弟目录 URI（后缀 ${suffix}）`,
      );
    }
    for (const rawSuffix of [';2', '&Co', "'s", ')2', ']2', '}2']) {
      const rawSibling = path.join(`${cjkHome}${rawSuffix}`, 'repo');
      assert.equal(
        sanitizeSidecarLogText(rawSibling, cjkHome),
        rawSibling,
        `不得误伤原始兄弟目录路径（后缀 ${rawSuffix}）`,
      );
    }
    // 合法定界符仍正常折叠
    assert.equal(sanitizeSidecarLogText(cjkHomeUri, cjkHome), 'file:///%USERPROFILE%');
    assert.equal(
      sanitizeSidecarLogText(`${cjkHomeUri}, file:///C:/other`, cjkHome),
      'file:///%USERPROFILE%, file:///C:/other',
    );
    assert.equal(
      sanitizeSidecarLogText(`${cjkHomeUri}; next=1`, cjkHome),
      'file:///%USERPROFILE%; next=1',
    );
    assert.equal(
      sanitizeSidecarLogText(`(${cjkHomeUri}) '${cjkHomeUri}'`, cjkHome),
      "(file:///%USERPROFILE%) 'file:///%USERPROFILE%'",
    );
    assert.equal(
      sanitizeSidecarLogText(`http://127.0.0.1:41000/open?uri=${cjkHomeUri}&mode=read`, cjkHome),
      'http://127.0.0.1:41000/open?uri=file:///%USERPROFILE%&mode=read',
    );
    assert.equal(
      sanitizeSidecarLogText(`root=${encodeURIComponent(cjkHome)}&mode=read`, cjkHome),
      'root=%USERPROFILE%&mode=read',
    );
    assert.equal(
      sanitizeSidecarLogText(`PATH=${cjkHome};C:\\Windows`, cjkHome),
      'PATH=%USERPROFILE%;C:\\Windows',
    );

    // 3) CLI 子进程端到端验证 `node scripts/live.mjs sidecar-logs`
    const cli = spawnSync(process.execPath, [LIVE_SCRIPT_PATH, 'sidecar-logs'], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome },
    });
    assert.equal(cli.status, 0, `sidecar-logs CLI 失败：${cli.stderr}`);
    const parsedCli = JSON.parse(cli.stdout);
    assert.equal(parsedCli.diagFileExists, true);
    assert.equal(cli.stdout.toLowerCase().includes(tmpHome.toLowerCase()), false);
    assert.equal(cli.stdout.includes(fakeCsrf), false);
    assert.equal(cli.stdout.includes(fakeSkKey), false);
    assert.equal(cli.stdout.includes(fakePlainApiKey), false);
    assert.equal(cli.stdout.includes(fakeBoundarySecret), false);
    assert.ok(cli.stdout.includes('%USERPROFILE%'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('cmdPreflight 使用 resolveSpawnSpec 且 isDirectCliExecution/verifyInstall/probeInstalledMcp 复用 realpathSafe', async () => {
  const liveSrc = fs.readFileSync(LIVE_SCRIPT_PATH, 'utf8');
  assert.match(liveSrc, /resolveSpawnSpec\(agyPath,\s*\['--version'\]\)/);
  assert.match(liveSrc, /windowsVerbatimArguments/);

  // isDirectCliExecution 默认不注入 realpathSync 时正常工作
  assert.equal(isDirectCliExecution(LIVE_SCRIPT_PATH, pathToFileURL(LIVE_SCRIPT_PATH).href), true);

  // verifyInstall / probeInstalledMcp 当 realpathSync.native 抛 EPERM 时回落 realpathSync
  const installSrc = fs.readFileSync(path.join(path.dirname(LIVE_SCRIPT_PATH), 'lib', 'plugin-install.mjs'), 'utf8');
  const lsSrc = fs.readFileSync(path.join(path.dirname(LIVE_SCRIPT_PATH), 'lib', 'ls-and-mcp.mjs'), 'utf8');
  assert.match(installSrc, /realpathSafe\(installedDirCandidate,\s*\{\s*fsImpl\s*\}\)/);
  assert.match(lsSrc, /realpathSafe\(tmpBaseDir,\s*\{\s*fsImpl\s*\}\)/);
});
