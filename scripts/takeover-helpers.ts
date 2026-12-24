// scripts/takeover-helpers.ts — 离线接管演练共享的文件摘要、内核锁归属校验、原子目录替换、隔离 TEMP 与 stdio JSON-RPC 辅助

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ContractError, ERROR_CODES, resolvePluginIdentity, type PluginProfile } from '@ovsr/protocol';
import { WORKER_ROLE_ENV_KEY, readRuntimeState, realpathSafe } from '@ovsr/platform';

export interface FileDigestEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface LockFileSnapshot {
  readonly pid: number;
  readonly instanceId: string;
  readonly profile?: string;
}

export function normalizeForComparison(filePath: string): string {
  const normalized = path.resolve(filePath).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const c = normalizeForComparison(candidate);
  const b = normalizeForComparison(base);
  return c === b || c.startsWith(`${b}/`);
}

export function isPathStrictlyInside(candidate: string, base: string): boolean {
  const c = normalizeForComparison(candidate);
  const b = normalizeForComparison(base);
  return c.startsWith(`${b}/`);
}

export function pathsOverlap(a: string, b: string): boolean {
  return isPathInsideOrEqual(a, b) || isPathInsideOrEqual(b, a);
}

/** 计算与 packages/sidecar/src/lock.ts 完全一致的 OS 内核单飞互斥锁端点。 */
export function resolveSidecarKernelMutexPath(pluginDataDir: string): string {
  const realDir = realpathSafe(pluginDataDir);
  const normalized =
    process.platform === 'win32'
      ? path.resolve(realDir).replaceAll('\\', '/').toLowerCase()
      : path.resolve(realDir);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\ovsr-sidecar-lock-${hash}`;
  }
  if (process.platform === 'linux') {
    return `\0ovsr-sidecar-lock-${hash}`;
  }
  return path.join(realDir, 'sidecar-mutex.sock');
}

/**
 * 探测指定 pluginDataDir 的 OS 内核排他单飞锁是否正被活跃 Sidecar 持有：
 * - 返回 true：确有运行中 Sidecar 持有该目录内核锁；
 * - 返回 false：无人持有该目录内核锁（目录内的 sidecar-runtime.json 为外部副本拷贝或陈旧残留）。
 */
export function isSidecarKernelMutexHeld(pluginDataDir: string): Promise<boolean> {
  const mutexPath = resolveSidecarKernelMutexPath(pluginDataDir);
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;

    const finish = (held: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(held);
    };

    server.once('error', (err: NodeJS.ErrnoException) => {
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        // 忽略关闭错误
      }
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        finish(true);
        return;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    server.listen({ path: mutexPath, exclusive: true }, () => {
      server.close(() => finish(false));
    });
  });
}

export function readSidecarLockFile(targetDataDir: string): LockFileSnapshot | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(targetDataDir, 'sidecar.lock'), 'utf8'),
    ) as Partial<LockFileSnapshot>;
    if (typeof raw.pid === 'number' && typeof raw.instanceId === 'string') {
      return { pid: raw.pid, instanceId: raw.instanceId, profile: raw.profile };
    }
    return null;
  } catch {
    return null;
  }
}

export async function waitForKernelMutexReleased(
  pluginDataDir: string,
  timeoutMs: number = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline) {
    if (!(await isSidecarKernelMutexHeld(pluginDataDir))) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !(await isSidecarKernelMutexHeld(pluginDataDir));
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitForProcessStopped(
  pid: number,
  timeoutMs: number = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(100, timeoutMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

export function forceKillProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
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

export function computeDirectoryDigestManifest(rootDir: string): readonly FileDigestEntry[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) return [];

  const entries: FileDigestEntry[] = [];
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `[rehearsal] 演练目录严禁包含符号链接：${full}`, { reason: 'rehearsal_symlink_rejected' });
      }
      if (lstat.isDirectory()) {
        walk(full);
      } else if (lstat.isFile()) {
        const buf = fs.readFileSync(full);
        entries.push({
          path: path.relative(resolvedRoot, full).replaceAll('\\', '/'),
          bytes: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        });
      }
    }
  };
  walk(resolvedRoot);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function manifestsEqual(
  a: readonly FileDigestEntry[],
  b: readonly FileDigestEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]!.path !== b[i]!.path ||
      a[i]!.bytes !== b[i]!.bytes ||
      a[i]!.sha256 !== b[i]!.sha256
    ) {
      return false;
    }
  }
  return true;
}

export async function queryRunIdsReadOnly(safeDataDir: string, sql: string): Promise<readonly string[]> {
  const dbPath = path.join(safeDataDir, 'overseer-v4.sqlite');
  if (!fs.existsSync(dbPath) || !fs.lstatSync(dbPath).isFile()) {
    throw new ContractError(
      ERROR_CODES.NOT_FOUND,
      `副本数据目录缺少必需的 overseer-v4.sqlite 数据库文件：${dbPath}`,
      { reason: 'replica_db_missing', details: { dbPath } },
    );
  }
  const sqliteMod = (await import('node:sqlite')) as unknown as {
    readonly DatabaseSync: new (
      location: string,
      options?: { readonly readOnly?: boolean },
    ) => { prepare(s: string): { all(...p: unknown[]): unknown[] }; close(): void };
  };
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare(sql).all() as Array<{ readonly id?: string }>)
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  } finally {
    db.close();
  }
}

export function copyDirectoryTreeStrict(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir).sort()) {
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);
    const lstat = fs.lstatSync(srcPath);
    if (lstat.isSymbolicLink()) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `[rehearsal] 拒绝复制符号链接：${srcPath}`, { reason: 'rehearsal_symlink_rejected' });
    }
    if (lstat.isDirectory()) {
      copyDirectoryTreeStrict(srcPath, destPath);
    } else if (lstat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function replaceDirectoryAtomically(targetDir: string, stagedNewDir: string): void {
  const resolvedTarget = path.resolve(targetDir);
  const parentDir = path.dirname(resolvedTarget);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const swapOldDir = path.join(
    parentDir,
    `.rehearsal-old-${path.basename(resolvedTarget)}-${suffix}`,
  );

  const hadTarget = fs.existsSync(resolvedTarget);
  if (hadTarget) {
    fs.renameSync(resolvedTarget, swapOldDir);
  }
  try {
    fs.renameSync(stagedNewDir, resolvedTarget);
  } catch (err) {
    if (hadTarget && fs.existsSync(swapOldDir) && !fs.existsSync(resolvedTarget)) {
      try {
        fs.renameSync(swapOldDir, resolvedTarget);
      } catch {
        // 尽力恢复
      }
    }
    throw err;
  }
  if (hadTarget && fs.existsSync(swapOldDir)) {
    fs.rmSync(swapOldDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/**
 * 双目录两阶段原子替换（保留两份切换前目录直至两项替换均成功后再清理，任一步失败自动回滚两目录一致状态）。
 */
export function replaceDirectoryPairAtomically(
  first: { readonly targetDir: string; readonly stagedNewDir: string },
  second: { readonly targetDir: string; readonly stagedNewDir: string },
  renameFn: (oldPath: string, newPath: string) => void = fs.renameSync,
): void {
  const t1 = path.resolve(first.targetDir);
  const t2 = path.resolve(second.targetDir);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const old1 = path.join(path.dirname(t1), `.rehearsal-old-${path.basename(t1)}-${suffix}`);
  const old2 = path.join(path.dirname(t2), `.rehearsal-old-${path.basename(t2)}-${suffix}`);

  const had1 = fs.existsSync(t1);
  const had2 = fs.existsSync(t2);
  let movedOld1 = false;
  let placedNew1 = false;
  let movedOld2 = false;
  let placedNew2 = false;

  try {
    if (had1) {
      renameFn(t1, old1);
      movedOld1 = true;
    }
    renameFn(first.stagedNewDir, t1);
    placedNew1 = true;

    if (had2) {
      renameFn(t2, old2);
      movedOld2 = true;
    }
    renameFn(second.stagedNewDir, t2);
    placedNew2 = true;
  } catch (err) {
    if (placedNew2) {
      try { renameFn(t2, second.stagedNewDir); } catch { /* 尽力恢复 */ }
    }
    if (movedOld2 && !fs.existsSync(t2)) {
      try { renameFn(old2, t2); } catch { /* 尽力恢复 */ }
    }
    if (placedNew1) {
      try { renameFn(t1, first.stagedNewDir); } catch { /* 尽力恢复 */ }
    }
    if (movedOld1 && !fs.existsSync(t1)) {
      try { renameFn(old1, t1); } catch { /* 尽力恢复 */ }
    }
    throw err;
  }

  for (const stale of [old1, old2]) {
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

/**
 * 校验演练子进程显式传入的 TEMP/TMP/TMPDIR：
 * - 若值与宿主共享 tempDir 完全一致（如通过 createNonWorkerEnv 继承 process.env），视为未指定专属目录，交由演练自动派生隔离临时子目录；
 * - 凡显式指向其他路径（包括 <TEMP>/agy-overseer-data 等现役/敏感目录），立即交由 validateTempDir Fail-Closed 校验。
 */
export function resolveValidatedExplicitChildTemp(
  extra: Readonly<Record<string, string | undefined>> | undefined,
  hostTempDir: string,
  validateTempDir?: (label: string, candidate: string) => string,
): string | null {
  const hostTmp = realpathSafe(hostTempDir);
  const hostTmpNorm = normalizeForComparison(hostTmp);
  const tmpKeys = ['TEMP', 'TMP', 'TMPDIR'] as const;
  let resolved: string | null = null;

  for (const key of tmpKeys) {
    const raw = extra?.[key]?.trim();
    if (!raw) continue;
    const realCandidate = realpathSafe(raw);
    if (normalizeForComparison(realCandidate) === hostTmpNorm) {
      continue;
    }
    if (validateTempDir) {
      const checked = validateTempDir(`childEnv.${key}`, raw);
      if (resolved === null) resolved = checked;
    } else if (isPathStrictlyInside(realCandidate, hostTmp)) {
      if (resolved === null) resolved = realCandidate;
    }
  }
  return resolved;
}

/**
 * 为演练子进程构造隔离环境变量：
 * - 始终剥离 AGY_OVERSEER_WORKER_ROLE；
 * - 强校验调用方显式传入的 TEMP/TMP/TMPDIR 绝不指向或落入现役/敏感目录，最终生效临时目录强制隔离。
 */
export function prepareIsolatedChildEnv(
  anchorParentDir: string,
  extra?: Readonly<Record<string, string | undefined>>,
  validateTempDir?: (label: string, candidate: string) => string,
  hostTempDir: string = os.tmpdir(),
): {
  readonly env: Record<string, string | undefined>;
  readonly cleanup: () => void;
} {
  const clean: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === WORKER_ROLE_ENV_KEY) continue;
    clean[k] = v;
  }
  const setCi = (key: string, value: string | undefined): void => {
    const upper = key.toUpperCase();
    for (const k of Object.keys(clean)) { if (k.toUpperCase() === upper) delete clean[k]; }
    if (value !== undefined) clean[key] = value;
  };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k.toUpperCase() === 'PATH') setCi('PATH', v);
      else if (v === undefined) delete clean[k];
      else setCi(k, v);
    }
  }

  const validatedExtraTmp = resolveValidatedExplicitChildTemp(extra, hostTempDir, validateTempDir);

  let ownedTmpDir: string | null = null;
  const effectiveTmp =
    validatedExtraTmp ??
    (() => {
      const dir = path.join(
        anchorParentDir,
        `.rehearsal-rt-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
      );
      if (validateTempDir) validateTempDir('effectiveTempDir', dir);
      fs.mkdirSync(dir, { recursive: true });
      ownedTmpDir = dir;
      return dir;
    })();

  clean['TEMP'] = effectiveTmp;
  clean['TMP'] = effectiveTmp;
  clean['TMPDIR'] = effectiveTmp;

  const isolatedHome = path.join(effectiveTmp, `.rehearsal-home-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  const isolatedCodexHome = path.join(isolatedHome, '.codex');
  const isolatedHermesHome = path.join(isolatedHome, '.hermes');
  const isolatedAppData = path.join(isolatedHome, 'appdata');
  const isolatedLocalAppData = path.join(isolatedHome, 'localappdata');
  for (const d of [isolatedCodexHome, isolatedHermesHome, isolatedAppData, isolatedLocalAppData]) fs.mkdirSync(d, { recursive: true });
  setCi('HOME', isolatedHome);
  setCi('USERPROFILE', isolatedHome);
  setCi('CODEX_HOME', isolatedCodexHome);
  setCi('HERMES_HOME', isolatedHermesHome);
  if (!Object.keys(extra ?? {}).some((k) => k.toUpperCase() === 'APPDATA')) setCi('APPDATA', isolatedAppData);
  if (!Object.keys(extra ?? {}).some((k) => k.toUpperCase() === 'LOCALAPPDATA')) setCi('LOCALAPPDATA', isolatedLocalAppData);
  setCi('HERMES_CLI_PATH', undefined);
  return {
    env: clean,
    cleanup() {
      for (const dir of [isolatedHome, ownedTmpDir]) {
        if (dir && fs.existsSync(dir)) {
          try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略清理竞争 */ }
        }
      }
    },
  };
}

export interface LineRpcClient {
  send(payload: Record<string, unknown>): void;
  waitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  callTool(
    id: number,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{
    readonly isError?: boolean;
    readonly structuredContent: {
      readonly ok: boolean;
      readonly data?: unknown;
      readonly error?: unknown;
    };
  }>;
  close(): Promise<void>;
}

export function createLineRpcClient(child: ChildProcessWithoutNullStreams): LineRpcClient {
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  const decoder = new StringDecoder('utf8');
  let partial = '';

  const dispatchLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line) return;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const id = parsed['id'];
    if (typeof id !== 'number') return;
    const w = waiters.get(id);
    if (w) { waiters.delete(id); w(parsed); } else { responses.set(id, parsed); }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    partial += decoder.write(chunk);
    let idx = partial.indexOf('\n');
    while (idx !== -1) {
      dispatchLine(partial.slice(0, idx));
      partial = partial.slice(idx + 1);
      idx = partial.indexOf('\n');
    }
  });
  child.stdout.on('end', () => {
    partial += decoder.end();
    if (partial.trim().length > 0) {
      dispatchLine(partial);
      partial = '';
    }
  });

  const waitResponse = (id: number, timeoutMs = 15_000): Promise<Record<string, unknown>> => {
    const existing = responses.get(id);
    if (existing) {
      responses.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`[rehearsal:mcp] 等待 JSON-RPC 响应 id=${id} 超时。`));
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
    async callTool(id, name, args, timeoutMs = 20_000) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
      );
      const resp = (await waitResponse(id, timeoutMs)) as {
        readonly result?: {
          readonly isError?: boolean;
          readonly structuredContent: {
            readonly ok: boolean;
            readonly data?: unknown;
            readonly error?: unknown;
          };
        };
      };
      if (!resp.result) {
        throw new Error(`[rehearsal:mcp] 工具 ${name} 未返回 result：${JSON.stringify(resp)}`);
      }
      return resp.result;
    },
    async close() {
      if (child.exitCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

export interface NewBundleVerificationOptions {
  readonly profile: PluginProfile;
  readonly targetPluginDir: string;
  readonly targetDataDir: string;
  readonly expectedHistoricalCaseIds?: readonly string[];
  readonly expectedHistoricalRunIds?: readonly string[];
  readonly dispatchProbe?: {
    readonly projectPath: string;
    readonly adapter?: 'agy-acp' | 'codex-gpt' | 'hermes-acp';
    readonly brief?: string;
    readonly waitTimeoutSec?: number;
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
  readonly env: Record<string, string | undefined>;
}

export interface NewBundleVerificationResult {
  readonly serverName: string;
  readonly boardHtmlBytes: number;
  readonly newSidecarPid: number;
  readonly newInstanceId: string;
  readonly historicalCasesFound: readonly string[];
  readonly historicalRunsFound: readonly string[];
  readonly boardBootstrapOk: boolean;
  readonly boardListOk: boolean;
  readonly dispatchedRunId?: string;
  readonly dispatchedRunStatus?: string;
}

/** 实启新包 runtime/run-mcp.mjs，校验初始化、看板、列表、按预期 ID 精确点查历史记录与可选新派发。 */
export async function verifyNewBundleViaMcp(
  options: NewBundleVerificationOptions,
): Promise<NewBundleVerificationResult> {
  const identity = resolvePluginIdentity(options.profile);
  const runMcpPath = path.join(options.targetPluginDir, 'runtime', 'run-mcp.mjs');
  const mcpChild = spawn(
    process.execPath,
    [
      runMcpPath,
      `--plugin-root=${options.targetPluginDir}`,
      `--plugin-data=${options.targetDataDir}`,
    ],
    {
      cwd: options.targetPluginDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env,
    },
  );
  const rpc = createLineRpcClient(mcpChild);

  try {
    let nextRpcId = 1;
    const allocId = (): number => nextRpcId++;

    const initId = allocId();
    rpc.send({
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    });
    const initResp = (await rpc.waitResponse(initId)) as {
      readonly result: { readonly serverInfo: { readonly name: string } };
    };
    const serverName = initResp.result.serverInfo.name;
    if (serverName !== identity.mcpServerName) {
      throw new Error(
        `[rehearsal:new] MCP serverInfo.name 不匹配：期望 ${identity.mcpServerName}，实际 ${serverName}`,
      );
    }

    const readId = allocId();
    rpc.send({
      jsonrpc: '2.0',
      id: readId,
      method: 'resources/read',
      params: { uri: identity.boardResourceUri },
    });
    const readResp = (await rpc.waitResponse(readId)) as {
      readonly result: { readonly contents: ReadonlyArray<{ readonly text: string }> };
    };
    const boardHtmlBytes = Buffer.byteLength(readResp.result.contents[0]?.text ?? '', 'utf8');
    if (boardHtmlBytes <= 0) {
      throw new Error('[rehearsal:new] 新包 resources/read 返回空看板 HTML。');
    }

    const openBoard = await rpc.callTool(allocId(), 'overseer_open_board', {});
    if (!openBoard.structuredContent.ok) {
      throw new Error('[rehearsal:new] overseer_open_board 调用失败。');
    }
    const boardList = await rpc.callTool(allocId(), 'overseer_board_list', {
      scope: 'all',
      limit: 20,
    });
    if (!boardList.structuredContent.ok) {
      throw new Error('[rehearsal:new] overseer_board_list 调用失败。');
    }

    const caseListRes = await rpc.callTool(allocId(), 'overseer_query', {
      view: 'case_list',
      limit: 20,
    });
    if (!caseListRes.structuredContent.ok) {
      throw new Error('[rehearsal:new] overseer_query(case_list) 调用失败。');
    }
    const runListRes = await rpc.callTool(allocId(), 'overseer_query', {
      view: 'list',
      limit: 20,
    });
    if (!runListRes.structuredContent.ok) {
      throw new Error('[rehearsal:new] overseer_query(list) 调用失败。');
    }

    const historicalCasesFound: string[] = [];
    for (const expectedCaseId of options.expectedHistoricalCaseIds ?? []) {
      const res = await rpc.callTool(allocId(), 'overseer_query', {
        view: 'case_status',
        caseId: expectedCaseId,
      });
      if (!res.structuredContent.ok) {
        throw new Error(`[rehearsal:new] 新包未能精确读回历史 Case：${expectedCaseId}`);
      }
      historicalCasesFound.push(expectedCaseId);
    }

    const historicalRunsFound: string[] = [];
    for (const expectedRunId of options.expectedHistoricalRunIds ?? []) {
      const res = await rpc.callTool(allocId(), 'overseer_query', {
        view: 'status',
        runId: expectedRunId,
      });
      if (!res.structuredContent.ok) {
        throw new Error(`[rehearsal:new] 新包未能精确读回历史 Run：${expectedRunId}`);
      }
      historicalRunsFound.push(expectedRunId);
    }

    let dispatchedRunId: string | undefined;
    let dispatchedRunStatus: string | undefined;
    if (options.dispatchProbe) {
      const dispatchRes = await rpc.callTool(allocId(), 'overseer_dispatch', {
        requestId: `req-takeover-verify-${crypto.randomBytes(4).toString('hex')}`,
        adapter: options.dispatchProbe.adapter ?? 'agy-acp',
        purpose: 'consult',
        brief: options.dispatchProbe.brief ?? '接管后新派发验证',
        projectPath: options.dispatchProbe.projectPath,
      });
      if (!dispatchRes.structuredContent.ok) {
        throw new Error(
          `[rehearsal:new] 接管后新派发失败：${JSON.stringify(dispatchRes.structuredContent.error)}`,
        );
      }
      const dispatched = dispatchRes.structuredContent.data as {
        readonly caseId: string;
        readonly runId: string;
        readonly waitId: string;
      };
      dispatchedRunId = dispatched.runId;
      const waitTimeoutSec = options.dispatchProbe.waitTimeoutSec ?? 15;
      await rpc.callTool(
        allocId(),
        'overseer_wait',
        {
          targets: [{ kind: 'case', caseId: dispatched.caseId, waitId: dispatched.waitId }],
          mode: 'all',
          timeoutSec: waitTimeoutSec,
        },
        Math.max(15_000, (waitTimeoutSec + 10) * 1_000),
      );
      const statusRes = await rpc.callTool(allocId(), 'overseer_query', {
        view: 'status',
        runId: dispatched.runId,
      });
      dispatchedRunStatus = (statusRes.structuredContent.data as { readonly status?: string })
        ?.status;
      if (dispatchedRunStatus !== 'completed') {
        // 新派发超时或未完成时，先主动停稳本次演练创建的 Run，避免后续回退排空被 409 BUSY 阻断
        if (
          dispatchedRunStatus === 'starting' ||
          dispatchedRunStatus === 'running' ||
          dispatchedRunStatus === 'stopping'
        ) {
          try {
            await rpc.callTool(
              allocId(),
              'overseer_stop',
              {
                requestId: `req-rehearsal-stop-${crypto.randomBytes(4).toString('hex')}`,
                runId: dispatched.runId,
                reason: 'rehearsal_cleanup',
              },
              20_000,
            );
          } catch {
            // 尽力停止，后续回退再兜底强制停稳新 Sidecar
          }
        }
        throw new Error(
          `[rehearsal:new] 接管后新派发未正常完成，实际状态：${String(dispatchedRunStatus)}`,
        );
      }
    }

    const newState = readRuntimeState(path.join(options.targetDataDir, 'sidecar-runtime.json'));
    if (!newState) {
      throw new Error('[rehearsal:new] 未找到新包拉起的 Sidecar 运行态文件。');
    }

    return {
      serverName,
      boardHtmlBytes,
      newSidecarPid: newState.pid,
      newInstanceId: newState.instanceId,
      historicalCasesFound,
      historicalRunsFound,
      boardBootstrapOk: openBoard.structuredContent.ok,
      boardListOk: boardList.structuredContent.ok,
      dispatchedRunId,
      dispatchedRunStatus,
    };
  } finally {
    await rpc.close();
  }
}
