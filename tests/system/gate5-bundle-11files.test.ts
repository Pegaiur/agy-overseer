// tests/system/gate5-bundle-11files.test.ts — Gate 5 系统测试（保留历史文件名）：next/release 双 profile 13 文件单层静态包精准白名单、显式 8 项运行必检、零符号链接、HTML vm.Script 与仓外零 node_modules 实启 resources/read

import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { IPC_MAJOR, OVERSEER_VERSION, resolvePluginIdentity, type PluginProfile } from '@ovsr/protocol';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import { readRuntimeState } from '@ovsr/platform';
import {
  FORBIDDEN_BUNDLE_PATHS,
  PLUGIN_JSON_ALLOWED_KEYS,
  RELEASE_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES,
} from '../../scripts/bundle-manifest.ts';
import {
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  assembleRelease,
} from '../../scripts/build.ts';
import { readCanonicalSuggestedPrompts } from '../../scripts/version.ts';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';

function collectRelativeFilesNoSymlinks(rootDir: string, current: string = rootDir): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(current)) {
    const full = path.join(current, name);
    const lstat = fs.lstatSync(full);
    assert.equal(lstat.isSymbolicLink(), false, `静态包严禁符号链接：${full}`);
    if (lstat.isDirectory()) {
      out.push(...collectRelativeFilesNoSymlinks(rootDir, full));
    } else if (lstat.isFile()) {
      out.push(path.relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return out.sort();
}

function createLineRpc(child: ChildProcessWithoutNullStreams) {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = '';

  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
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
      idx = buf.indexOf('\n');
    }
  });

  return {
    send(payload: Record<string, unknown>): void {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse(id: number, timeoutMs = 8_000): Promise<Record<string, unknown>> {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`等待 JSON-RPC 响应 id=${id} 超时`));
        }, timeoutMs);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    async close(): Promise<void> {
      if (child.exitCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 1_500);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

for (const profile of ['next', 'release'] as const satisfies readonly PluginProfile[]) {
  test(`Gate 5 ${RELEASE_BUNDLE_FILES.length} 文件纯静态单层包（profile=${profile}）：白名单、结构、vm.Script 与仓外零 node_modules 实启 resources/read`, async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ovsr-gate5-11files-${profile}-`));
    const identity = resolvePluginIdentity(profile);
    const targetDir = path.join(tmpRoot, identity.pluginName);
    const pluginDataDir = path.join(tmpRoot, 'plugin-data');

    try {
      const assembled = await assembleRelease({
        profile,
        targetDir,
        minify: profile === 'release',
      });

      assert.equal(assembled.profile, profile);
      assert.equal(assembled.pluginName, identity.pluginName);

      // 1. 精准 13 文件白名单、显式原 8 项运行必检、零多余/禁用路径、零符号链接
      const actualFiles = collectRelativeFilesNoSymlinks(targetDir);
      assert.deepEqual(actualFiles, [...RELEASE_BUNDLE_FILES].sort());
      assert.equal(STATIC_RUNTIME_REQUIRED_FILES.length, 8);
      for (const critical of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs', 'dist/board.html'] as const) {
        assert.ok(
          (STATIC_RUNTIME_REQUIRED_FILES as readonly string[]).includes(critical),
          `STATIC_RUNTIME_REQUIRED_FILES 必须显式包含 ${critical}`,
        );
      }
      for (const forbidden of FORBIDDEN_BUNDLE_PATHS) {
        assert.equal(fs.existsSync(path.join(targetDir, forbidden)), false, `禁止存在：${forbidden}`);
      }

      // 2. 核验 plugin.json 精确 8 规范键
      const pluginJson = JSON.parse(
        fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.deepEqual(Object.keys(pluginJson).sort(), [...PLUGIN_JSON_ALLOWED_KEYS].sort());
      assert.equal('disabled' in pluginJson, false);
      assert.equal(pluginJson['name'], identity.pluginName);
      assert.equal(pluginJson['displayName'], identity.displayName);
      assert.equal(pluginJson['version'], OVERSEER_VERSION);
      assert.ok(String(pluginJson['description']).startsWith(`v${OVERSEER_VERSION} `));
      assert.equal(pluginJson['author'], 'Pegaiur');
      assert.equal(pluginJson['repository'], 'https://github.com/Pegaiur/agy-overseer');
      assert.equal(pluginJson['homepage'], 'https://github.com/Pegaiur/agy-overseer#readme');
      const prompts = pluginJson['suggestedPrompts'] as string[];
      assert.ok(Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= 3);
      assert.deepEqual(prompts, [...readCanonicalSuggestedPrompts()]);

      // 3. 核验 mcp_config.json 规范参数与后台等待工具
      const mcpConfig = JSON.parse(
        fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      const srv = mcpConfig.mcpServers[identity.mcpServerName]!;
      assert.ok(srv);
      assert.equal(srv['command'], 'node');
      assert.deepEqual(srv['args'], [
        '${PLUGIN_ROOT}/runtime/run-mcp.mjs',
        '--plugin-root=${PLUGIN_ROOT}',
        '--plugin-data=${PLUGIN_DATA}',
      ]);
      assert.equal(srv['timeoutSeconds'], 660);
      assert.deepEqual(srv['tools'], {
        overseer_wait: { background: 'always' },
        overseer_submit_wait: { background: 'always' },
      });

      // 4. 核验随包 README / LICENSE / NOTICE 纯净无本机路径泄漏
      const readme = fs.readFileSync(path.join(targetDir, 'README.md'), 'utf8');
      for (const bad of ['reload-dev', 'scripts/live', 'dev-temp/', 'W:/dev', 'W:\\dev']) {
        assert.equal(readme.includes(bad), false, `随包 README 禁止包含 ${bad}`);
      }
      const notice = fs.readFileSync(path.join(targetDir, 'NOTICE'), 'utf8');
      assert.ok(notice.includes('@modelcontextprotocol/ext-apps'));
      assert.ok(notice.includes('Apache License'));
      assert.ok(notice.includes('Version 2.0, January 2004'));
      assert.ok(notice.includes('END OF TERMS AND CONDITIONS'));
      assert.ok(notice.includes('zod'));
      assert.ok(notice.includes('`react`'));
      assert.ok(notice.includes('`react-dom`'));
      assert.ok(notice.includes('`scheduler`'));
      assert.ok(notice.includes('Meta Platforms, Inc.'));
      assert.equal(notice.includes('W:/dev'), false);
      assert.equal(notice.includes('C:\\Users'), false);

      // 5. 核验 dist/board.html 结构、UTF-8 前 1024B、单 style/script、vm.Script 与 < 10 MiB
      const htmlPath = path.join(targetDir, 'dist', 'board.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      assert.ok(htmlBytes > 0 && htmlBytes < MAX_BOARD_HTML_BYTES);
      assert.ok(
        /<meta\s+charset=["']?utf-8["']?\s*\/?>/i.test(
          Buffer.from(html, 'utf8').subarray(0, 1024).toString('utf8'),
        ),
      );
      const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
      const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
      assert.equal(styles.length, 1);
      assert.equal(scripts.length, 1);
      assert.ok(html.includes('id="overseer-root"'));
      assert.ok(html.includes(`data-profile="${profile}"`));
      assert.ok(html.includes(`data-resource-uri="${identity.boardResourceUri}"`));
      assert.ok(scripts[0]![1]!.includes('overseer_board_list'));
      assert.ok(scripts[0]![1]!.includes('react19'));
      assert.equal(scripts[0]![1]!.includes('<!--'), false);
      assert.equal(styles[0]![1]!.includes('.ov-salon-'), false);
      new vm.Script(scripts[0]![1]!, { filename: `gate5-${profile}-board.js` });
      assert.equal(/['"`]node:[a-z0-9_/-]+/i.test(html), false, 'board.html 严禁包含 node:* 模块字面量');
      for (const badToken of [
        'outerHTML',
        'insertAdjacentHTML',
        '.development.js',
        ...HOST_ONLY_TOOL_NAMES,
      ]) {
        assert.equal(html.includes(badToken), false, `board.html 严禁包含 ${badToken}`);
      }

      // 6. 核验双运行包体积 < 16 MiB、无旧定位器、含 4 个规范诊断标识与 --plugin-root=/--plugin-data=
      for (const rel of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs'] as const) {
        const code = fs.readFileSync(path.join(targetDir, rel), 'utf8');
        const sz = Buffer.byteLength(code, 'utf8');
        assert.ok(sz > 0 && sz < MAX_RUNTIME_BUNDLE_BYTES, `${rel} 体积应 < 16 MiB`);
        assert.equal(code.includes('repo-root.json'), false);
        assert.equal(code.includes('DEV_LOCATOR_MISSING'), false);
        for (const reqToken of [
          'PLATFORM_UNSUPPORTED',
          'WORKER_CONTEXT',
          'NODE_UNSUPPORTED',
          'SQLITE_UNAVAILABLE',
          '--plugin-root=',
          '--plugin-data=',
        ]) {
          assert.ok(code.includes(reqToken), `${rel} 缺少 ${reqToken}`);
        }
      }

      // 7. 在仓外零 node_modules 单层静包中实启 run-mcp.mjs（传 --plugin-root 与 --plugin-data），
      // 既验证 resources/read 零 Sidecar 拉起返回真实 board.html，又实测 tools/call 懒启同级 run-sidecar.mjs！
      let sidecarPid: number | undefined;
      const offlineEnv = createIsolatedOfflineEnv({ rootDir: tmpRoot, includeGit: false });
      const mcpChild = spawn(
        process.execPath,
        [
          path.join(targetDir, 'runtime', 'run-mcp.mjs'),
          `--plugin-root=${targetDir}`,
          `--plugin-data=${pluginDataDir}`,
        ],
        {
          cwd: targetDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: offlineEnv.env,
        },
      );
      const rpc = createLineRpc(mcpChild);
      try {
        rpc.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        });
        const initResp = (await rpc.waitResponse(1)) as {
          result: { serverInfo: { name: string } };
        };
        assert.equal(initResp.result.serverInfo.name, identity.mcpServerName);

        rpc.send({
          jsonrpc: '2.0',
          id: 2,
          method: 'resources/read',
          params: { uri: identity.boardResourceUri },
        });
        const readResp = (await rpc.waitResponse(2)) as {
          result: { contents: Array<{ uri: string; mimeType: string; text: string }> };
        };
        assert.equal(readResp.result.contents[0]?.uri, identity.boardResourceUri);
        assert.equal(readResp.result.contents[0]?.mimeType, 'text/html;profile=mcp-app');
        assert.equal(readResp.result.contents[0]?.text, html);
        assert.equal(
          fs.existsSync(path.join(pluginDataDir, 'sidecar-runtime.json')),
          false,
          'resources/read 严禁拉起 Sidecar',
        );

        // 调用 overseer_open_board 触发单飞懒启同级 runtime/run-sidecar.mjs
        rpc.send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'overseer_open_board', arguments: {} },
        });
        const openResp = (await rpc.waitResponse(3, 12_000)) as {
          result: { structuredContent: { ok: boolean; data: { instanceId: string; bootstrapOnly: boolean } } };
        };
        assert.equal(openResp.result.structuredContent.ok, true);
        assert.equal(openResp.result.structuredContent.data.bootstrapOnly, true);

        const rtState = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
        assert.ok(rtState, `${profile} 完包必须成功懒启同级 run-sidecar.mjs`);
        assert.equal(rtState.ipcMajor, IPC_MAJOR);
        assert.equal(rtState.profile, profile);
        assert.equal(rtState.instanceId, openResp.result.structuredContent.data.instanceId);
        sidecarPid = rtState.pid;
      } finally {
        await rpc.close();
        if (sidecarPid && Number.isInteger(sidecarPid) && sidecarPid > 0) {
          try {
            process.kill(sidecarPid, 'SIGTERM');
          } catch {
            // 进程已退出
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        offlineEnv.cleanup();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
}
