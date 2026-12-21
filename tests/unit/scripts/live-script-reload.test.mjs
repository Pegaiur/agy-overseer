// tests/unit/scripts/live-script-reload.test.mjs — scripts/live.mjs 纯编排、描述守卫、七阶段早停与 L1–L3 契约单元测试（零 child_process）。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION, TOOL_DEFS } from '../../../src/shared/contract.mjs';
import {
  EXIT_CODES,
  LiveStageError,
  buildWorkspaceUri,
  checkBuild,
  checkMcpContract,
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
  uninstallPlugin,
  verifyInstall,
  verifySidecar,
} from '../../../scripts/live.mjs';
import { EXPECTED_MCP_TOOLS, assertInside } from '../../../scripts/lib/common.mjs';
import { makeFakeBundleRepo } from '../../support/builders.mjs';
import { REPO_ROOT, withTempDir } from '../../support/env.mjs';

const LIVE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live.mjs');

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

test('1. isDirectCliExecution Windows 大小写不敏感守卫与入口/Worker 拒绝', () => {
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

test('2. 描述读取守卫（缺失、dataDir 被替换为文件、损坏 JSON、字段非法）均零请求', async (t) => {
  const tmpHome = withTempDir(t, 'agy-live-desc-home-');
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
});

test('3. decodeReloadReply 与 reloadSidecar 提交/轮换/离线懒起/流超限/超时矩阵', async (t) => {
  const tmpHome = withTempDir(t, 'agy-live-rotate-home-');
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
  const rStaleOff = await reloadSidecar({ userHome: tmpHome, allowInitialOffline: true, fetchImpl: deadFetch });
  assert.equal(rStaleOff.ok, true);
  assert.equal(rStaleOff.reloadState, 'offline_idle');
  assert.equal(rStaleOff.offlinePendingLazyStart, true);
  const vStaleOff = await verifySidecar({ userHome: tmpHome, allowOffline: true, fetchImpl: deadFetch });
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

  // 正常轮换 A -> ENOENT -> B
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
      if (url.endsWith('/v1/admin/reload')) return makeJsonResponse(202, { draining: true, instanceId: 'inst-A' });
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
});

test('4. reload-dev 七阶段编排、逐阶段早停与全量 10 工具 checkMcpContract / probeInstalledMcp（L2 懒起语义）', async (t) => {
  const tmpHome = withTempDir(t, 'agy-live-pipeline-home-');
  const tmpRepo = withTempDir(t, 'agy-live-pipeline-repo-');
  makeFakeBundleRepo(tmpRepo);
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

  // 初始离线场景：支持按需懒起 L2 语义
  const tmpOffHome = withTempDir(t, 'agy-live-pipeline-off-home-');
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

  // 首阶段缺件早停
  const badRepo = withTempDir(t, 'agy-live-bad-repo-');
  makeFakeBundleRepo(badRepo, { omitRel: 'dist/board.html' });
  const earlyStop = await runReload('reload-dev', { env: {}, userHome: tmpHome, repoRoot: badRepo });
  assert.equal(earlyStop.ok, false);
  assert.equal(earlyStop.stages[0].code, 'BUILD_NOT_READY');
  assert.equal(earlyStop.stages[1].status, 'skipped');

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
});

test('5. buildWorkspaceUri 编码、assertInside 越界拒绝与退役目录拦截', (t) => {
  const uri = buildWorkspaceUri('W:\\dev\\中文 空格\\repo');
  assert.ok(uri.startsWith('file:///'));
  assert.ok(uri.includes('%20'));
  assert.throws(() => assertInside('W:\\outside', 'W:\\inside', 'test'), LiveStageError);

  const tmpRepo = withTempDir(t, 'agy-live-retired-repo-');
  const tmpHome = withTempDir(t, 'agy-live-retired-home-');
  makeFakeBundleRepo(tmpRepo);
  fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'subagents'), { recursive: true });
  assert.throws(() => checkBuild({ repoRoot: tmpRepo }), (e) => e instanceof LiveStageError && e.code === 'BUILD_NOT_READY');
  assert.throws(() => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }), (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED');
  fs.rmSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'subagents'), { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'sidecars'), { recursive: true });
  assert.throws(() => checkBuild({ repoRoot: tmpRepo }), (e) => e instanceof LiveStageError && e.code === 'BUILD_NOT_READY');
  assert.throws(() => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }), (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED');
});

test('6. scripts/live.mjs 核心导出子集守卫', async () => {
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
  assert.equal(Object.hasOwn(liveMod, 'cmdConfigurePolicy'), false, '已移除 cmdConfigurePolicy');
});
