// tests/support/v6-w3a-r1-harness.ts — Wave 3A R1 回归测试共享夹具与断言辅助

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IpcClient, createRuntimeLayout } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import type { startSidecar } from '@ovsr/sidecar';
import type { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from './test-env.ts';

export type StartedSidecar = Awaited<ReturnType<typeof startSidecar>>;
export type FakeStartHook = NonNullable<Parameters<typeof createFakeDriver>[0]>['onStart'];

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeTinyPng(filePath: string): void {
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8ffff3f0005fe02fea7d66b6c0000000049454e44ae426082',
    'hex',
  );
  fs.writeFileSync(filePath, pngBytes);
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil timed out');
}

export interface McpRawResp {
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: {
      readonly ok: boolean;
      readonly data?: Record<string, unknown>;
      readonly error?: Record<string, unknown>;
    };
  };
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export async function callRaw(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpRawResp> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return (resp ?? {}) as unknown as McpRawResp;
}

export async function callOk<T = Record<string, unknown>>(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const resp = await callRaw(mcp, id, name, args);
  assert.equal(resp.error, undefined, `${name} 不应返回 JSON-RPC error: ${JSON.stringify(resp.error)}`);
  assert.equal(
    resp.result?.structuredContent?.ok,
    true,
    `${name} 期望 ok=true，实际: ${JSON.stringify(resp.result?.structuredContent)}`,
  );
  return resp.result!.structuredContent!.data as T;
}

export async function callIpc(
  sidecar: StartedSidecar,
  op: string,
  input: Record<string, unknown>,
): Promise<{
  readonly ok: boolean;
  readonly data?: Record<string, unknown>;
  readonly error?: Record<string, unknown>;
}> {
  const client = new IpcClient({
    host: '127.0.0.1',
    port: sidecar.runtime.port,
    expectedInstanceId: sidecar.runtime.instanceId,
    expectedProfile: 'next',
  });
  const res = await client.request<{
    ok: boolean;
    data?: Record<string, unknown>;
    error?: Record<string, unknown>;
  }>({
    method: 'POST',
    path: '/v1/call',
    isWrite: true,
    body: { op, input },
    timeoutMs: 5_000,
  });
  return res.body;
}

export function assertMcpErr(
  resp: McpRawResp,
  code: string,
  reason?: string,
  label = 'call',
): void {
  assert.equal(resp.error, undefined, `${label} 期望业务错而非 -32602: ${JSON.stringify(resp.error)}`);
  assert.equal(resp.result?.isError, true, `${label} 必须返回 isError=true`);
  const err = resp.result?.structuredContent?.error;
  assert.ok(err, `${label} 缺少 error 分支`);
  assert.equal(err['code'], code, `${label} 错误码不匹配: ${JSON.stringify(err)}`);
  if (reason !== undefined) {
    assert.equal(err['reason'], reason, `${label} reason 不匹配: ${JSON.stringify(err)}`);
  }
}

export function assertRpcInvalid(resp: McpRawResp, label: string): void {
  assert.ok(resp.error, `${label} 期望 JSON-RPC -32602，实际: ${JSON.stringify(resp)}`);
  assert.equal(resp.error.code, -32602, `${label} 期望 -32602，实际 ${resp.error.code}`);
}

export function countActiveWriteLocks(sidecar: StartedSidecar): number {
  return sidecar.store!.listBoardWorkspaces().filter((w) => w.writerRunId !== null).length;
}

export function createR1Harness(
  prefix: string,
  options?: {
    readonly manualAgy?: boolean;
    readonly onAgyStart?: FakeStartHook;
    readonly onHermesStart?: FakeStartHook;
    readonly workersJson?: Record<string, unknown>;
  },
) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  const pluginDataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir,
    tempDir: path.join(dir, 'tmp'),
    env,
  });
  if (options?.workersJson) {
    fs.writeFileSync(layout.workersConfigPath, JSON.stringify(options.workersJson, null, 2), 'utf8');
  }

  const agyFake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: {
      autoSettle: !options?.manualAgy,
      settleDelayMs: 15,
      outcome: { status: 'completed', summary: 'agy done', reportText: 'agy report' },
    },
    ...(options?.onAgyStart ? { onStart: options.onAgyStart } : {}),
  });
  const codexFake = createFakeDriver({
    id: 'codex-gpt',
    defaultScript: {
      autoSettle: true,
      settleDelayMs: 15,
      outcome: { status: 'completed', summary: 'codex done', reportText: 'codex report' },
    },
  });
  const hermesFake = createFakeDriver({
    id: 'hermes-acp',
    defaultScript: {
      autoSettle: true,
      settleDelayMs: 15,
      outcome: { status: 'completed', summary: 'hermes done', reportText: 'hermes report' },
    },
    ...(options?.onHermesStart ? { onStart: options.onHermesStart } : {}),
  });

  const registry = new DriverRegistry()
    .registerAdapter(agyFake)
    .registerAdapter(codexFake)
    .registerAdapter(hermesFake);

  return { dir, repoDir, env, layout, agyFake, codexFake, hermesFake, registry };
}
