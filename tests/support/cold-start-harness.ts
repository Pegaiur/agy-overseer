// tests/support/cold-start-harness.ts — 仓外冷启动系统测试辅助夹具（外部 Git 仓、日志驱动 shim、MCP stdio 客户端与坐标断言）

import assert from 'node:assert/strict';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import { formatWinNodeScriptCmd } from './test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const COLD_START_REPO_ROOT = path.resolve(__dirname, '..', '..');
export const COLD_START_BUILD_SCRIPT = path.join(COLD_START_REPO_ROOT, 'scripts', 'build.ts');
const FAKE_ACP_WORKER = path.join(__dirname, 'fake-acp-worker.ts');
const FAKE_CODEX_SERVER = path.join(__dirname, 'fake-codex-server.ts');

export const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function toLocalFileUri(absPath: string): string {
  const posix = absPath.replaceAll('\\', '/');
  return posix.startsWith('/') ? `file://${posix}` : `file:///${posix}`;
}

export function killPidForce(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // 进程已退出
  }
}

export function initExternalGitRepo(
  repoDir: string,
  repoMarker: string,
  options: { readonly withSubServices?: boolean; readonly withImage?: boolean } = {},
): void {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  // 同名冲突业务文件，用于核实跨仓不串仓、不误读他仓同名文件
  fs.writeFileSync(
    path.join(repoDir, 'src', 'config.ts'),
    `export const REPO_IDENTITY = '${repoMarker}';\n`,
    'utf8',
  );
  if (options.withSubServices) {
    fs.mkdirSync(path.join(repoDir, 'services', 'billing', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'services', 'orders', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'services', 'billing', 'src', 'handler.ts'),
      `export const SERVICE = '${repoMarker}:billing';\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'services', 'orders', 'src', 'handler.ts'),
      `export const SERVICE = '${repoMarker}:orders';\n`,
      'utf8',
    );
  }
  if (options.withImage) {
    fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'assets', 'ui-shot.png'), TINY_PNG);
  }
  const git = (args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'coldstart@example.com']);
  git(['config', 'user.name', 'Cold Start Test']);
  git(['add', '.']);
  git(['commit', '-m', `init ${repoMarker}`]);
}

export function createLoggingDriverShimBinDir(baseDir: string): {
  readonly binDir: string;
  readonly acpScenarioFile: string;
  readonly codexScenarioFile: string;
  readonly acpLogDir: string;
  readonly codexLogDir: string;
} {
  const binDir = path.join(baseDir, 'bin');
  const acpLogDir = path.join(baseDir, 'logs-acp');
  const codexLogDir = path.join(baseDir, 'logs-codex');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(acpLogDir, { recursive: true });
  fs.mkdirSync(codexLogDir, { recursive: true });

  const acpScenarioFile = path.join(baseDir, 'acp-scenario.json');
  const codexScenarioFile = path.join(baseDir, 'codex-scenario.json');

  const acpWrapper = path.join(binDir, 'agy-wrapper.mjs');
  fs.writeFileSync(
    acpWrapper,
    [
      `import crypto from 'node:crypto';`,
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `const sf = process.env.OVSR_COLD_ACP_SCENARIO_FILE;`,
      `const base = sf && fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : {};`,
      `const logDir = process.env.OVSR_COLD_ACP_LOG_DIR;`,
      `if (logDir) {`,
      `  const id = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(3).toString('hex');`,
      `  base.logPath = path.join(logDir, 'acp-' + id + '.json');`,
      `}`,
      `delete process.env.OVSR_FAKE_ACP_SCENARIO_FILE;`,
      `process.env.OVSR_FAKE_ACP_SCENARIO = JSON.stringify(base);`,
      `await import(${JSON.stringify(pathToFileURL(FAKE_ACP_WORKER).href)});`,
    ].join('\n'),
    'utf8',
  );

  const codexWrapper = path.join(binDir, 'codex-wrapper.mjs');
  fs.writeFileSync(
    codexWrapper,
    [
      `import crypto from 'node:crypto';`,
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `const sf = process.env.OVSR_COLD_CODEX_SCENARIO_FILE;`,
      `const base = sf && fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : {};`,
      `const logDir = process.env.OVSR_COLD_CODEX_LOG_DIR;`,
      `if (logDir) {`,
      `  const id = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(3).toString('hex');`,
      `  base.logPath = path.join(logDir, 'codex-' + id + '.json');`,
      `}`,
      `delete process.env.OVSR_FAKE_CODEX_SCENARIO_FILE;`,
      `process.env.OVSR_FAKE_CODEX_SCENARIO = JSON.stringify(base);`,
      `await import(${JSON.stringify(pathToFileURL(FAKE_CODEX_SERVER).href)});`,
    ].join('\n'),
    'utf8',
  );

  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(acpWrapper), 'utf8');
    fs.writeFileSync(path.join(binDir, 'codex.cmd'), formatWinNodeScriptCmd(codexWrapper), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${acpWrapper}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      `#!/bin/sh\nexec "${process.execPath}" "${codexWrapper}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }

  return { binDir, acpScenarioFile, codexScenarioFile, acpLogDir, codexLogDir };
}

export interface AcpCapturedLog {
  readonly cwd: string;
  readonly methods: readonly string[];
  readonly paramsByMethod: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  readonly serverRequestResponses: readonly Readonly<Record<string, unknown>>[];
}

export interface CodexCapturedLog {
  readonly cwd: string;
  readonly methods: readonly string[];
  readonly paramsByMethod: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
}

export function readJsonLogs<T>(dir: string): T[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as T);
}

export function clearDirFiles(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

export function assertSingleAcpCoordAndFile(params: {
  readonly logDir: string;
  readonly expectedCwd: string;
  readonly expectedRel: string;
  readonly fileCheck?: { readonly rel: string; readonly marker: string };
  readonly label: string;
}): void {
  const logs = readJsonLogs<AcpCapturedLog>(params.logDir);
  assert.equal(logs.length, 1, `${params.label} 必须精确产生 1 条 ACP 日志，实得 ${logs.length}`);
  const actualCwd = realpathSafe(logs[0]!.cwd);
  assert.equal(
    foldPathKey(actualCwd),
    foldPathKey(realpathSafe(params.expectedCwd)),
    `${params.label} 实际 cwd 不匹配：期望 ${params.expectedCwd}，实际 ${actualCwd}`,
  );
  const promptText = String(
    ((logs[0]!.paramsByMethod['session/prompt']?.[0]?.['prompt'] as Array<Record<string, unknown>>)?.[0]?.['text']) ?? '',
  );
  assert.ok(promptText.includes('实际工作目录='), `${params.label} 首轮必须注入坐标锚点`);
  assert.ok(
    promptText.includes(`相对检出偏移=${params.expectedRel}`),
    `${params.label} 坐标锚点相对检出偏移应为 ${params.expectedRel}`,
  );
  if (params.fileCheck) {
    const fileContent = fs.readFileSync(path.join(actualCwd, params.fileCheck.rel), 'utf8');
    assert.ok(
      fileContent.includes(params.fileCheck.marker),
      `${params.label} 同名业务文件 ${params.fileCheck.rel} 应命中 ${params.fileCheck.marker}，实得 ${fileContent.trim()}`,
    );
  }
}

export interface McpRpcClient {
  send(payload: Record<string, unknown>): void;
  waitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  callToolRaw(
    id: number,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  callTool(
    id: number,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ isError?: boolean; structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> } }>;
  setRootsResponder(fn: () => readonly { readonly uri: string; readonly name?: string }[]): void;
  close(): Promise<void>;
}

export function createMcpRpcClient(child: ChildProcessWithoutNullStreams): McpRpcClient {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let rootsResponder: () => readonly { readonly uri: string; readonly name?: string }[] = () => [];
  let partial = '';

  child.stdout.on('data', (chunk: Buffer) => {
    partial += chunk.toString('utf8');
    let idx = partial.indexOf('\n');
    while (idx !== -1) {
      const line = partial.slice(0, idx).trim();
      partial = partial.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed['method'] === 'string' && parsed['id'] !== undefined) {
          if (parsed['method'] === 'roots/list') {
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: parsed['id'],
                result: { roots: rootsResponder() },
              })}\n`,
            );
          }
        } else if (typeof parsed['id'] === 'number') {
          const id = parsed['id'];
          const waiter = waiters.get(id);
          if (waiter) {
            waiters.delete(id);
            waiter(parsed);
          } else {
            responses.set(id, parsed);
          }
        }
      }
      idx = partial.indexOf('\n');
    }
  });

  const waitResponse = (id: number, timeoutMs = 25_000) => {
    const existing = responses.get(id);
    if (existing) {
      responses.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 JSON-RPC 响应 id=${id} 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  return {
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitResponse,
    async callToolRaw(id, name, args, timeoutMs = 25_000) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
      );
      return await waitResponse(id, timeoutMs);
    },
    async callTool(id, name, args, timeoutMs = 25_000) {
      const resp = (await this.callToolRaw(id, name, args, timeoutMs)) as {
        result?: {
          isError?: boolean;
          structuredContent: { ok: boolean; data?: unknown; error?: Record<string, unknown> };
        };
      };
      assert.ok(resp.result, `工具 ${name} 期望返回 result，实际：${JSON.stringify(resp)}`);
      return resp.result;
    },
    setRootsResponder(fn) {
      rootsResponder = fn;
    },
    async close() {
      if (!child.killed && child.exitCode === null) {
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

export function collectFilesRecursive(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, base));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).replaceAll('\\', '/'));
    }
  }
  return out.sort();
}
