// tests/live/runtime-baseline.test.ts — L0/Runtime 隔离基线实测（仓外零 node_modules + 含空格/中文路径直启 11 文件静包）

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { IPC_MAJOR, resolvePluginIdentity } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES } from '@ovsr/protocol/tools';
import { assertIsolatedNextDataDir, readRuntimeState, realpathSafe } from '@ovsr/platform';
import { assembleRelease } from '../../scripts/build.ts';
import { buildStrictOfflineAuditEnv } from '../../scripts/replica-audit.ts';
import { createLineRpcClient, isSidecarKernelMutexHeld } from '../../scripts/takeover-helpers.ts';
import { drainAndStopSidecar } from '../../scripts/takeover-rehearsal.ts';

test('runtime 基线：仓外含空格与中文路径零 node_modules 直启 11 文件静包、入口校验、懒启复用与排空冷重启', async (t) => {
  const suite = process.env['OVSR_LIVE_SUITE'] ?? 'runtime';
  if (suite !== 'runtime' && suite !== 'all') {
    t.skip(`当前 --suite=${suite}，跳过 runtime 基线测试。`);
    return;
  }

  const identity = resolvePluginIdentity('next');
  const outerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-live-runtime-'));
  const bundleDir = path.join(outerRoot, '插件 基线 目录', identity.pluginName);
  const pluginDataDir = realpathSafe(path.join(outerRoot, 'runtime-baseline-data'));
  fs.mkdirSync(pluginDataDir, { recursive: true });
  assertIsolatedNextDataDir(pluginDataDir);
  const offlineEnv = buildStrictOfflineAuditEnv(path.join(outerRoot, 'offline-env'));

  t.diagnostic(`[live:runtime] node=${process.version} execPath=${process.execPath}`);
  t.diagnostic(`[live:runtime] bundleDir=${bundleDir}`);

  try {
    await assembleRelease({ profile: 'next', targetDir: bundleDir, minify: false });
    assert.equal(
      fs.existsSync(path.join(bundleDir, 'node_modules')),
      false,
      '仓外 11 文件静包严禁包含 node_modules',
    );

    const runMcpPath = path.join(bundleDir, 'runtime', 'run-mcp.mjs');
    const spawnMcp = () =>
      spawn(
        process.execPath,
        [runMcpPath, `--plugin-root=${bundleDir}`, `--plugin-data=${pluginDataDir}`],
        {
          cwd: bundleDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: offlineEnv.env,
        },
      );

    // 1. 首个 MCP 客户端：initialize / tools/list / resources/list / resources/read（零 Sidecar 拉起）
    const mcp1 = spawnMcp();
    const rpc1 = createLineRpcClient(mcp1);
    let firstInstanceId = '';
    try {
      rpc1.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      });
      const initResp = (await rpc1.waitResponse(1)) as {
        readonly result: { readonly serverInfo: { readonly name: string } };
      };
      assert.equal(initResp.result.serverInfo.name, identity.mcpServerName);

      rpc1.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const toolsResp = (await rpc1.waitResponse(2)) as {
        readonly result: { readonly tools: ReadonlyArray<Record<string, unknown>> };
      };
      assert.deepEqual(
        toolsResp.result.tools.map((tool) => tool['name']),
        [...CANONICAL_TOOL_NAMES],
      );
      const openBoardTool = toolsResp.result.tools.find(
        (tool) => tool['name'] === 'overseer_open_board',
      );
      const meta = openBoardTool?.['_meta'] as Record<string, unknown> | undefined;
      assert.deepEqual(meta?.['com.google.antigravity/ui'], {
        entrypoints: [
          { type: 'global', title: 'Overseer' },
          { type: 'aux_pane', title: 'Overseer', hideFloatingComposer: true },
        ],
      });

      rpc1.send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
      const resList = (await rpc1.waitResponse(3)) as {
        readonly result: { readonly resources: ReadonlyArray<{ readonly uri: string; readonly mimeType: string }> };
      };
      assert.equal(resList.result.resources.length, 1);
      assert.equal(resList.result.resources[0]?.uri, identity.boardResourceUri);
      assert.equal(resList.result.resources[0]?.mimeType, 'text/html;profile=mcp-app');

      rpc1.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: identity.boardResourceUri },
      });
      const resRead = (await rpc1.waitResponse(4)) as {
        readonly result: { readonly contents: ReadonlyArray<{ readonly text: string }> };
      };
      assert.ok((resRead.result.contents[0]?.text ?? '').includes('overseer-root'));
      assert.equal(
        fs.existsSync(path.join(pluginDataDir, 'sidecar-runtime.json')),
        false,
        'resources/read 严禁触发 Sidecar 懒启动',
      );

      // 2. 触发懒启动与 SQLite 建库
      const projRes = await rpc1.callTool(5, 'overseer_query', { view: 'projects' });
      assert.equal(projRes.structuredContent.ok, true);
      assert.equal(fs.existsSync(path.join(pluginDataDir, 'overseer-v4.sqlite')), true);
      const runtime1 = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
      assert.ok(runtime1, '懒启动后必须落盘合法 sidecar-runtime.json');
      assert.equal(runtime1.ipcMajor, IPC_MAJOR);
      assert.equal(runtime1.profile, 'next');
      firstInstanceId = runtime1.instanceId;

      // 3. 第二个 MCP 客户端并发接入并验证复用同一 Sidecar 实例
      const mcp2 = spawnMcp();
      const rpc2 = createLineRpcClient(mcp2);
      try {
        rpc2.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {} },
        });
        await rpc2.waitResponse(1);
        const openRes = await rpc2.callTool(2, 'overseer_open_board', {});
        assert.equal(openRes.structuredContent.ok, true);
        const openData = openRes.structuredContent.data as { readonly instanceId?: string };
        assert.equal(openData.instanceId, firstInstanceId, '第二 MCP 客户端必须复用同一 Sidecar 实例');
      } finally {
        await rpc2.close();
      }
    } finally {
      await rpc1.close();
    }

    // 4. 排空停机并核实内核互斥锁释放
    const drained = await drainAndStopSidecar(pluginDataDir, 10_000, {}, { forceOnBusy: true });
    assert.equal(drained.hadRunningSidecar, true);
    assert.equal(drained.drained, true);
    assert.equal(await isSidecarKernelMutexHeld(pluginDataDir), false);

    // 5. 冷重启一次验证新 instanceId 正常上线后再干净退出
    const mcp3 = spawnMcp();
    const rpc3 = createLineRpcClient(mcp3);
    try {
      rpc3.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      });
      await rpc3.waitResponse(1);
      const openRes = await rpc3.callTool(2, 'overseer_open_board', {});
      assert.equal(openRes.structuredContent.ok, true);
      const openData = openRes.structuredContent.data as { readonly instanceId?: string };
      assert.ok(openData.instanceId && openData.instanceId !== firstInstanceId);
    } finally {
      await rpc3.close();
      await drainAndStopSidecar(pluginDataDir, 10_000, {}, { forceOnBusy: true });
    }
  } finally {
    try {
      await drainAndStopSidecar(pluginDataDir, 10_000, {}, { forceOnBusy: true });
    } catch {
      // 忽略已停止的 Sidecar
    }
    offlineEnv.cleanup();
    if (fs.existsSync(outerRoot)) {
      fs.rmSync(outerRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
});
