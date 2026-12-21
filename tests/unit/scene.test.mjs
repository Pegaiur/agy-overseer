// 原生现场打开器单元测试：校验 GUI 启动项 windowsHide: false、explorer 参数安全引号与目录链安全边界。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { realpathSafe, resolveWindowsSystemRoot } from '../../src/platform/fs-security.mjs';
import { createSceneOpener, formatExplorerFolderArg } from '../../src/sidecar/scene.mjs';

function makeFakeSpawn({ failSync = false, emitError = false } = {}) {
  const calls = [];
  const spawnImpl = (exe, args, opts) => {
    const rec = { exe, args: [...args], opts: { ...opts }, unrefCalled: false };
    calls.push(rec);
    if (failSync) {
      throw new Error('simulated sync spawn failure');
    }
    const child = new EventEmitter();
    child.unref = () => {
      rec.unrefCalled = true;
    };
    queueMicrotask(() => {
      if (emitError) {
        child.emit('error', new Error('ENOENT'));
      } else {
        child.emit('spawn');
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

test('1. formatExplorerFolderArg：盘符根不加外引号、普通与含逗号/等号/空格路径显式加双引号', () => {
  assert.equal(formatExplorerFolderArg('W:\\'), 'W:\\');
  assert.equal(formatExplorerFolderArg('c:\\\\'), 'c:\\');
  assert.equal(
    formatExplorerFolderArg('D:\\repos\\demo-app\\dev-temp\\salon-12345678'),
    '"D:\\repos\\demo-app\\dev-temp\\salon-12345678"',
  );
  assert.equal(
    formatExplorerFolderArg('W:\\dev\\a,b=c d\\dev-temp\\salon-12345678\\'),
    '"W:\\dev\\a,b=c d\\dev-temp\\salon-12345678"',
  );
});

test('2. Case 现场默认启动器：优先打开 owned worktree，否则打开 projectRoot，并正确引号保护逗号/等号/空格', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scene-case-'));
  const projRoot = path.join(tmpRoot, 'proj a,b=c');
  const wtRoot = path.join(tmpRoot, 'wt a=b,c');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  try {
    const { spawnImpl, calls } = makeFakeSpawn();
    const openScene = createSceneOpener({ spawnImpl });
    const resWt = await openScene({
      caseRecord: {
        id: 'case-1',
        title: '架构返工委托',
        projectRoot: projRoot,
        workspaces: [{ id: 'ws-1', kind: 'worktree', checkoutRoot: wtRoot }],
      },
      project: { projectId: 'demo', root: projRoot },
    });

    assert.equal(resWt.kind, 'worktree');
    assert.equal(resWt.opened, true);
    assert.equal(resWt.copyId.toLowerCase(), realpathSafe(wtRoot).toLowerCase());
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].exe.toLowerCase(),
      path.win32.join(resolveWindowsSystemRoot(process.env), 'explorer.exe').toLowerCase(),
    );
    assert.deepEqual(calls[0].args, [`"${resWt.copyId}"`]);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.equal(calls[0].opts.windowsVerbatimArguments, true);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].unrefCalled, true);

    const resProj = await openScene({
      caseRecord: {
        id: 'case-2',
        title: '直写委托',
        projectRoot: projRoot,
        workspaces: [],
      },
      project: { projectId: 'demo', root: projRoot },
    });
    assert.equal(resProj.kind, 'project');
    assert.equal(resProj.opened, true);
    assert.equal(resProj.copyId.toLowerCase(), realpathSafe(projRoot).toLowerCase());
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('3. GPT 线程深链与 ACP direct/worktree 默认启动器均显式传 windowsHide:false 且不启用 shell', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scene-runs-'));
  const projRoot = path.join(tmpRoot, 'repo,1');
  const wtRoot = path.join(tmpRoot, 'wt=2');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  try {
    const { spawnImpl, calls } = makeFakeSpawn();
    const openScene = createSceneOpener({ spawnImpl });

    const gptRes = await openScene({
      run: {
        runId: 'r-gpt',
        adapter: 'codex-gpt',
        title: 'GPT 调研',
        binding: { threadId: 'thr-12345678' },
      },
      project: { projectId: 'demo', root: projRoot },
    });
    const expectedSysRoot = resolveWindowsSystemRoot(process.env);
    assert.equal(gptRes.opened, true);
    assert.equal(
      calls[0].exe.toLowerCase(),
      path.win32.join(expectedSysRoot, 'System32', 'rundll32.exe').toLowerCase(),
    );
    assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', 'codex://threads/thr-12345678']);
    assert.equal(calls[0].opts.windowsHide, false);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, 'ignore');

    const directRes = await openScene({
      run: {
        runId: 'r-direct',
        adapter: 'agy-acp',
        title: 'ACP 直写',
        input: { purpose: 'research', profile: 'helium-high', isolation: 'direct' },
      },
      project: { projectId: 'demo', root: projRoot },
    });
    assert.equal(directRes.opened, true);
    assert.equal(
      calls[1].exe.toLowerCase(),
      path.win32.join(expectedSysRoot, 'explorer.exe').toLowerCase(),
    );
    assert.deepEqual(calls[1].args, [`"${directRes.copyId}"`]);
    assert.equal(calls[1].opts.windowsHide, false);
    assert.equal(calls[1].opts.windowsVerbatimArguments, true);

    const wtRes = await openScene({
      run: {
        runId: 'r-wt',
        adapter: 'agy-acp',
        title: 'ACP 工作树',
        input: { purpose: 'implement', isolation: 'worktree' },
        binding: { worktree: wtRoot },
      },
      project: { projectId: 'demo', root: projRoot },
    });
    assert.equal(wtRes.opened, true);
    assert.equal(
      calls[2].exe.toLowerCase(),
      path.win32.join(expectedSysRoot, 'explorer.exe').toLowerCase(),
    );
    assert.deepEqual(calls[2].args, [`"${wtRes.copyId}"`]);
    assert.equal(calls[2].opts.windowsHide, false);
    assert.equal(calls[2].opts.windowsVerbatimArguments, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('4. spawn 异步 error 与同步抛错均诚实返回 opened:false 及回退复制路径', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scene-err-'));
  const caseDir = path.join(tmpRoot, 'case-dir');
  fs.mkdirSync(caseDir, { recursive: true });

  try {
    const errSpawn = makeFakeSpawn({ emitError: true });
    const openerErr = createSceneOpener({ spawnImpl: errSpawn.spawnImpl });
    const resErr = await openerErr({
      caseRecord: { id: 'case-e1', title: '错误测试', projectRoot: caseDir, workspaces: [] },
      project: { projectId: 'demo', root: caseDir },
    });
    assert.equal(resErr.opened, false);
    assert.ok(resErr.fallback.includes(resErr.copyId));
    assert.equal(errSpawn.calls.length, 1);

    const syncSpawn = makeFakeSpawn({ failSync: true });
    const openerSync = createSceneOpener({ spawnImpl: syncSpawn.spawnImpl });
    const resSync = await openerSync({
      caseRecord: { id: 'case-e2', title: '同步异常', projectRoot: caseDir, workspaces: [] },
      project: { projectId: 'demo', root: caseDir },
    });
    assert.equal(resSync.opened, false);
    assert.ok(resSync.fallback.includes(resSync.copyId));
    assert.equal(syncSpawn.calls.length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('5. 安全边界不可削弱：网络路径、缺失目录均在 spawn 前拒绝（0 次进程唤起）', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scene-sec-'));
  const missingDir = path.join(tmpRoot, 'missing-case-dir');

  try {
    const { spawnImpl, calls } = makeFakeSpawn();
    const openScene = createSceneOpener({ spawnImpl });

    const netRes = await openScene({
      caseRecord: { id: 'case-net', title: '网络路径', projectRoot: '\\\\server\\share\\proj', workspaces: [] },
      project: { projectId: 'demo', root: '\\\\server\\share\\proj' },
    });
    assert.equal(netRes.opened, false);
    assert.equal(calls.length, 0);

    const missing = await openScene({
      caseRecord: { id: 'case-miss', title: '缺失', projectRoot: missingDir, workspaces: [] },
      project: { projectId: 'demo', root: missingDir },
    });
    assert.equal(missing.opened, false);
    assert.ok(missing.label.includes('目录缺失'));
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('6. 非 C:\\Windows 的 SystemRoot 应切换 explorer.exe 与 rundll32.exe 目标路径', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scene-sysroot-'));
  const projRoot = path.join(tmpRoot, 'repo');
  fs.mkdirSync(projRoot, { recursive: true });
  const origSystemRoot = process.env.SystemRoot;
  try {
    process.env.SystemRoot = 'D:\\WinAlt';
    const { spawnImpl, calls } = makeFakeSpawn();
    const openScene = createSceneOpener({ spawnImpl });

    const directRes = await openScene({
      run: {
        runId: 'r-alt-dir',
        adapter: 'agy-acp',
        title: '备选系统目录测试',
        input: { purpose: 'research', profile: 'helium-high', isolation: 'direct' },
      },
      project: { projectId: 'demo', root: projRoot },
    });
    assert.equal(directRes.opened, true);

    const gptRes = await openScene({
      run: {
        runId: 'r-alt-gpt',
        adapter: 'codex-gpt',
        title: '备选深链测试',
        binding: { threadId: 'thr-87654321' },
      },
      project: { projectId: 'demo', root: projRoot },
    });
    assert.equal(gptRes.opened, true);

    assert.equal(calls[0].exe.toLowerCase(), 'd:\\winalt\\explorer.exe');
    assert.equal(calls[1].exe.toLowerCase(), 'd:\\winalt\\system32\\rundll32.exe');
  } finally {
    if (origSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = origSystemRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
