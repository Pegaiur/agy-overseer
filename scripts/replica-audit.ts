// scripts/replica-audit.ts — 隔离历史副本只读审计工具（仅在临时工作副本上运行静包，严禁修改输入副本或触碰现役；不削弱 readRuntimeState Fail-Closed）

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  isPluginProfile,
  type PluginProfile,
} from '@ovsr/protocol';
import { WORKER_ROLE_ENV_KEY } from '@ovsr/platform';
import { assembleRelease } from './build.ts';
import {
  copyDirectoryTreeStrict,
  createLineRpcClient,
  isSidecarKernelMutexHeld,
} from './takeover-helpers.ts';
import {
  assertRehearsalPathIsolated,
  drainAndStopSidecar,
  type RehearsalIsolationContext,
} from './takeover-rehearsal.ts';

export const GA_LEGACY_RUNTIME_WARNING_PREFIX = 'GA_STOP_LEGACY_REQUIRED' as const;

export interface ReplicaAuditCliOptions {
  readonly snapshotDir: string;
  readonly pluginDir?: string;
  readonly profile: PluginProfile;
}

export interface ReplicaAuditOptions extends RehearsalIsolationContext {
  readonly snapshotDir: string;
  readonly pluginDir?: string;
  readonly profile?: PluginProfile;
  readonly maxBoardPages?: number;
  readonly pageLimit?: number;
}

export interface ReplicaAuditReport {
  readonly snapshotDir: string;
  readonly profile: PluginProfile;
  readonly integrityOk: boolean;
  readonly integrityMessages: readonly string[];
  readonly legacyRuntimeMissingProfile: boolean;
  readonly runtimeWarnings: readonly string[];
  readonly removedStaleFiles: readonly string[];
  readonly snapshotUnchanged: boolean;
  readonly workersConfigPresent: boolean;
  readonly workersSource: string | null;
  readonly workersStatus: string | null;
  readonly workerWarnings: readonly string[];
  readonly workersJsonUnchanged: boolean;
  readonly paginationComplete: boolean;
  readonly pagesFetched: number;
  readonly minPageLimitUsed: number;
  readonly sanitizedArtifactPathCount: number;
  readonly auditedCaseCount: number;
  readonly auditedRunCount: number;
  readonly caseIds: readonly string[];
  readonly runIds: readonly string[];
}

interface FileStateSnapshot {
  readonly exists: boolean;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly content?: Buffer;
}

function captureFileState(filePath: string): FileStateSnapshot {
  if (!fs.existsSync(filePath)) return { exists: false };
  const st = fs.lstatSync(filePath);
  if (!st.isFile()) return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  return {
    exists: true,
    size: st.size,
    mtimeMs: st.mtimeMs,
    content: fs.readFileSync(filePath),
  };
}

function fileStatesEqual(a: FileStateSnapshot, b: FileStateSnapshot): boolean {
  if (a.exists !== b.exists || a.size !== b.size || a.mtimeMs !== b.mtimeMs) return false;
  if (a.content && b.content) return a.content.equals(b.content);
  return a.content === b.content;
}

interface DirEntryMeta {
  readonly relPath: string;
  readonly isDirectory: boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

function captureDirMeta(rootDir: string, current: string = rootDir): readonly DirEntryMeta[] {
  const out: DirEntryMeta[] = [];
  for (const name of fs.readdirSync(current).sort()) {
    const full = path.join(current, name);
    const st = fs.lstatSync(full);
    const relPath = path.relative(rootDir, full).replaceAll('\\', '/');
    out.push({
      relPath,
      isDirectory: st.isDirectory(),
      size: st.size,
      mtimeMs: st.mtimeMs,
    });
    if (st.isDirectory()) {
      out.push(...captureDirMeta(rootDir, full));
    }
  }
  return out;
}

function dirMetaEqual(a: readonly DirEntryMeta[], b: readonly DirEntryMeta[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]!.relPath !== b[i]!.relPath ||
      a[i]!.isDirectory !== b[i]!.isDirectory ||
      a[i]!.size !== b[i]!.size ||
      a[i]!.mtimeMs !== b[i]!.mtimeMs
    ) {
      return false;
    }
  }
  return true;
}

export function parseReplicaAuditCliOptions(argv: readonly string[]): ReplicaAuditCliOptions {
  let snapshotDir: string | undefined;
  let pluginDir: string | undefined;
  let profile: PluginProfile = 'next';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--snapshot-dir' && i + 1 < argv.length) {
      snapshotDir = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--snapshot-dir=')) {
      snapshotDir = arg.slice('--snapshot-dir='.length);
    } else if (arg === '--plugin-dir' && i + 1 < argv.length) {
      pluginDir = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--plugin-dir=')) {
      pluginDir = arg.slice('--plugin-dir='.length);
    } else if (arg === '--profile' && i + 1 < argv.length) {
      const val = argv[i + 1]!;
      if (!isPluginProfile(val)) {
        throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `非法 --profile：${val}`);
      }
      profile = val;
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      const val = arg.slice('--profile='.length);
      if (!isPluginProfile(val)) {
        throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `非法 --profile：${val}`);
      }
      profile = val;
    } else if (arg.startsWith('-')) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `replica-audit 不支持的参数：${arg}`);
    }
  }

  if (!snapshotDir || snapshotDir.trim().length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      '必须显式提供隔离副本目录 --snapshot-dir=<tmp>。',
    );
  }

  return { snapshotDir, pluginDir, profile };
}

const DRIVER_CLI_BASENAMES = ['agy', 'codex', 'hermes'] as const;
const WIN_CLI_EXTS = ['.exe', '.cmd', '.bat', '.com', ''] as const;

function hasExternalDriverCli(dir: string, platform: NodeJS.Platform): boolean {
  const exts = platform === 'win32' ? WIN_CLI_EXTS : ([''] as const);
  for (const base of DRIVER_CLI_BASENAMES) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${base}${ext}`);
      try {
        const lst = fs.lstatSync(candidate);
        if (!lst.isDirectory()) return true;
      } catch (err) {
        const code = (err as { readonly code?: string } | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
      }
    }
  }
  return false;
}

function exposeSingleNodeExe(nodeBinDir: string, safeBinDir: string, platform: NodeJS.Platform): string {
  fs.mkdirSync(safeBinDir, { recursive: true });
  const exeName = platform === 'win32' ? 'node.exe' : 'node';
  const src = path.join(nodeBinDir, exeName);
  const dest = path.join(safeBinDir, exeName);
  if (!fs.existsSync(src)) return safeBinDir;
  if (!fs.existsSync(dest)) {
    try { fs.linkSync(src, dest); return safeBinDir; } catch { /* 回退 */ }
    try { fs.symlinkSync(src, dest); return safeBinDir; } catch { /* 回退 */ }
    if (platform === 'win32') {
      fs.writeFileSync(path.join(safeBinDir, 'node.cmd'), `@echo off\r\n"${src}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(dest, `#!/bin/sh\nexec "${src}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
    }
  }
  return safeBinDir;
}

export function buildStrictOfflineAuditEnv(
  isolatedRoot: string,
  options: { readonly nodeBinDir?: string } = {},
): {
  readonly env: Record<string, string | undefined>;
  readonly cleanup: () => void;
} {
  const homeDir = path.join(isolatedRoot, 'home');
  const appDataDir = path.join(isolatedRoot, 'appdata');
  const localAppDataDir = path.join(isolatedRoot, 'localappdata');
  const codexHome = path.join(homeDir, '.codex');
  const hermesHome = path.join(homeDir, '.hermes');
  const tempDir = path.join(isolatedRoot, 'tmp');
  const safeBinDir = path.join(isolatedRoot, 'safe-bin');
  for (const dir of [homeDir, appDataDir, localAppDataDir, codexHome, hermesHome, tempDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const nodeBinDir = options.nodeBinDir ?? path.dirname(process.execPath);
  const pathDirs: string[] = [];
  if (hasExternalDriverCli(nodeBinDir, process.platform)) {
    pathDirs.push(exposeSingleNodeExe(nodeBinDir, safeBinDir, process.platform));
  } else {
    pathDirs.push(nodeBinDir);
  }
  if (process.platform === 'win32') {
    const sysRoot = process.env['SystemRoot'] ?? process.env['SYSTEMROOT'] ?? 'C:\\Windows';
    pathDirs.push(path.join(sysRoot, 'System32'), sysRoot);
  } else {
    pathDirs.push('/usr/bin', '/bin');
  }

  const clean: Record<string, string | undefined> = {};
  const skipUpper = new Set([
    WORKER_ROLE_ENV_KEY,
    'HERMES_CLI_PATH',
    'CODEX_CLI_PATH',
    'PATH',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'CODEX_HOME',
    'HERMES_HOME',
    'TEMP',
    'TMP',
    'TMPDIR',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (skipUpper.has(k.toUpperCase())) continue;
    clean[k] = v;
  }

  clean['PATH'] = pathDirs.join(sep);
  clean['HOME'] = homeDir;
  clean['USERPROFILE'] = homeDir;
  clean['APPDATA'] = appDataDir;
  clean['LOCALAPPDATA'] = localAppDataDir;
  clean['CODEX_HOME'] = codexHome;
  clean['HERMES_HOME'] = hermesHome;
  clean['HERMES_CLI_PATH'] = path.join(isolatedRoot, '__offline_hermes_disabled__');
  clean['CODEX_CLI_PATH'] = path.join(isolatedRoot, '__offline_codex_disabled__');
  clean['TEMP'] = tempDir;
  clean['TMP'] = tempDir;
  clean['TMPDIR'] = tempDir;

  return {
    env: clean,
    cleanup() {
      if (fs.existsSync(isolatedRoot)) {
        try {
          fs.rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // Windows 句柄延迟释放兜底
        }
      }
    },
  };
}

async function checkSqliteIntegrityReadOnly(
  dbPath: string,
): Promise<{ readonly integrityOk: boolean; readonly integrityMessages: readonly string[] }> {
  if (!fs.existsSync(dbPath) || !fs.lstatSync(dbPath).isFile()) {
    throw new ContractError(
      ERROR_CODES.NOT_FOUND,
      `副本数据目录缺少 overseer-v4.sqlite：${dbPath}`,
      { reason: 'replica_db_missing', details: { dbPath } },
    );
  }
  const sqliteMod = (await import('node:sqlite')) as unknown as {
    readonly DatabaseSync: new (
      location: string,
      options?: { readonly readOnly?: boolean },
    ) => {
      prepare(s: string): { all(...p: unknown[]): Array<Record<string, unknown>> };
      close(): void;
    };
  };
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const messages = rows.map((row) => String(Object.values(row)[0] ?? ''));
    const ok = messages.length === 1 && messages[0]?.toLowerCase() === 'ok';
    return { integrityOk: ok, integrityMessages: messages };
  } finally {
    db.close();
  }
}

/** 仅在一次性工作副本数据库内清空历史产物绝对路径（防止看板投影调用 realpathSafe 访问原现役目录）。 */
export async function sanitizeWorkingCopyArtifactPaths(workDbPath: string): Promise<number> {
  const sqliteMod = (await import('node:sqlite')) as unknown as {
    readonly DatabaseSync: new (location: string) => {
      prepare(s: string): {
        all(...p: unknown[]): Array<Record<string, unknown>>;
        run(...p: unknown[]): unknown;
      };
      exec(s: string): void;
      close(): void;
    };
  };
  const db = new sqliteMod.DatabaseSync(workDbPath);
  let sanitizedCount = 0;
  try {
    const rows = db.prepare('SELECT id, result_json FROM runs WHERE result_json IS NOT NULL').all();
    const updateStmt = db.prepare('UPDATE runs SET result_json = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const id = row['id'];
        const rawJson = row['result_json'];
        if (typeof id !== 'string' || typeof rawJson !== 'string') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const obj = parsed as Record<string, unknown>;
        let changed = false;
        for (const key of ['reportPath', 'diffPath', 'artifactPath'] as const) {
          if (typeof obj[key] === 'string') {
            obj[key] = null;
            changed = true;
          }
        }
        if (changed) {
          updateStmt.run(JSON.stringify(obj), id);
          sanitizedCount += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
  return sanitizedCount;
}

function inspectLegacyRuntimeFile(runtimePath: string): {
  readonly legacyRuntimeMissingProfile: boolean;
  readonly warnings: string[];
} {
  if (!fs.existsSync(runtimePath)) {
    return { legacyRuntimeMissingProfile: false, warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  } catch {
    return {
      legacyRuntimeMissingProfile: false,
      warnings: ['副本 sidecar-runtime.json JSON 解析失败（陈旧或损坏文件）。'],
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      legacyRuntimeMissingProfile: false,
      warnings: ['副本 sidecar-runtime.json 非 JSON 对象。'],
    };
  }
  const raw = parsed as Record<string, unknown>;
  const warnings: string[] = [];
  let missingProfile = false;
  if (!isPluginProfile(raw['profile'])) {
    missingProfile = true;
    warnings.push(
      `${GA_LEGACY_RUNTIME_WARNING_PREFIX}: 副本 sidecar-runtime.json 缺少合法 profile 字段（旧版运行态）；生产 readRuntimeState 保持 Fail-Closed 拒收，正式 GA 切换前必须确认并停稳旧版 Sidecar。`,
    );
  }
  if (raw['ipcMajor'] !== IPC_MAJOR) {
    warnings.push(
      `副本 sidecar-runtime.json ipcMajor=${String(raw['ipcMajor'])} 与当前期望 ${IPC_MAJOR} 不一致。`,
    );
  }
  return { legacyRuntimeMissingProfile: missingProfile, warnings };
}

/**
 * 对经 assertRehearsalPathIsolated 校验的隔离历史副本执行严格只读审计：
 * 1. 复制输入副本到一次性临时工作副本（严禁直接只读打开 WAL 库以免在输入副本生成 -shm/-wal）；
 * 2. 在工作副本上执行 SQLite 只读 PRAGMA integrity_check 并核查原 sidecar-runtime.json 缺 profile 告警（不放松 readRuntimeState）；
 * 3. 仅在工作副本内清理陈旧运行态/锁并启动静态包，确保输入副本与原运行状态零改写；
 * 4. 在严格离线隔离环境下校验 workers.json 零 workerWarnings 与零磁盘回写（比对原文与 mtime/size），
 *    并按独立双游标完成标记全量扫查 Case/Run 投影（触达 maxPages 未完结时 Fail-Closed 拒绝静默截断）。
 */
export async function runReplicaAudit(options: ReplicaAuditOptions): Promise<ReplicaAuditReport> {
  const profile: PluginProfile = options.profile ?? 'next';
  const isolation: RehearsalIsolationContext = {
    homeDir: options.homeDir,
    tempDir: options.tempDir,
    repoRoot: options.repoRoot,
  };
  const safeSnapshotDir = assertRehearsalPathIsolated('snapshotDir', options.snapshotDir, isolation);
  const safePluginDirArg = options.pluginDir
    ? assertRehearsalPathIsolated('pluginDir', options.pluginDir, isolation)
    : undefined;

  if (await isSidecarKernelMutexHeld(safeSnapshotDir)) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `副本目录内核单飞锁正被活跃 Sidecar 持有，拒绝审计：${safeSnapshotDir}`,
      { reason: 'sidecar_mutex_held' },
    );
  }

  const snapshotBeforeMeta = captureDirMeta(safeSnapshotDir);

  // 1. 先复制到一次性临时工作副本（copyDirectoryTreeStrict 严格拒绝符号链接，绝不在拒链前读取外部目标），
  //    再于工作副本内检查旧 sidecar-runtime.json、执行 PRAGMA integrity_check、清理陈旧运行态/锁并启动静态包
  const tempWorkRoot = fs.mkdtempSync(path.join(options.tempDir ?? os.tmpdir(), 'ovsr-replica-audit-'));
  const workDataDir = path.join(tempWorkRoot, 'work-data');
  const bundleDir = safePluginDirArg ?? path.join(tempWorkRoot, 'bundle');
  const offlineEnv = buildStrictOfflineAuditEnv(path.join(tempWorkRoot, 'offline-env'));

  let legacyCheck: {
    readonly legacyRuntimeMissingProfile: boolean;
    readonly warnings: readonly string[];
  } = { legacyRuntimeMissingProfile: false, warnings: [] };
  let integrityOk = false;
  let integrityMessages: readonly string[] = [];
  const removedStaleFiles: string[] = [];
  let workersSource: string | null = null;
  let workersStatus: string | null = null;
  let workerWarnings: string[] = [];
  let workersConfigPresent = false;
  let workersJsonUnchanged = true;
  let paginationComplete = false;
  let pagesFetched = 0;
  let sanitizedArtifactPathCount = 0;
  const caseIds = new Set<string>();
  const runIds = new Set<string>();
  const maxPages = Math.max(1, options.maxBoardPages ?? 1_000);
  const pageLimit = Math.min(50, Math.max(1, Math.floor(options.pageLimit ?? 50)));
  let currentLimit = pageLimit;
  let minPageLimitUsed = pageLimit;

  try {
    copyDirectoryTreeStrict(safeSnapshotDir, workDataDir);
    legacyCheck = inspectLegacyRuntimeFile(path.join(workDataDir, 'sidecar-runtime.json'));
    const workDbPath = path.join(workDataDir, 'overseer-v4.sqlite');
    const integrity = await checkSqliteIntegrityReadOnly(workDbPath);
    integrityOk = integrity.integrityOk;
    integrityMessages = integrity.integrityMessages;
    sanitizedArtifactPathCount = await sanitizeWorkingCopyArtifactPaths(workDbPath);
    for (const staleName of ['sidecar-runtime.json', 'sidecar.lock'] as const) {
      const stalePath = path.join(workDataDir, staleName);
      if (fs.existsSync(stalePath)) {
        fs.rmSync(stalePath, { force: true });
        removedStaleFiles.push(staleName);
      }
    }

    const workWorkersPath = path.join(workDataDir, 'workers.json');
    const workersBefore = captureFileState(workWorkersPath);
    workersConfigPresent = workersBefore.exists;

    if (!safePluginDirArg) {
      await assembleRelease({ profile, targetDir: bundleDir, minify: false });
    }
    const runMcpPath = path.join(bundleDir, 'runtime', 'run-mcp.mjs');
    const mcpChild = spawn(
      process.execPath,
      [runMcpPath, `--plugin-root=${bundleDir}`, `--plugin-data=${workDataDir}`],
      {
        cwd: bundleDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: offlineEnv.env,
      },
    );
    const rpc = createLineRpcClient(mcpChild);
    try {
      let nextId = 1;
      const initId = nextId++;
      rpc.send({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      });
      await rpc.waitResponse(initId);

      // 直接经自适应折半的 overseer_board_list 首张成功页采集 Worker 目录与告警，
      // 避免固定 limit=3 的 overseer_open_board 在大简报历史库上先报 TOO_LARGE 阻断分页
      let cursor: string | null = null;
      let casesCursor: string | null = null;
      let runsDone = false;
      let casesDone = false;
      let halveRetries = 0;

      while (pagesFetched < maxPages) {
        const listArgs: Record<string, unknown> = { scope: 'all', limit: currentLimit };
        if (!runsDone && cursor) listArgs['cursor'] = cursor;
        if (!casesDone && casesCursor) listArgs['casesCursor'] = casesCursor;
        const listRes = await rpc.callTool(nextId++, 'overseer_board_list', listArgs);
        if (!listRes.structuredContent.ok) {
          const errObj = listRes.structuredContent.error as { readonly code?: string } | undefined;
          if (errObj?.code === ERROR_CODES.TOO_LARGE) {
            if (currentLimit <= 1 || halveRetries >= 8) {
              throw new ContractError(
                ERROR_CODES.TOO_LARGE,
                `[replica-audit] 单条看板记录仍超过 RPC 体积上限（limit=${currentLimit}），无法完成分页审计。`,
                { details: { currentLimit, pagesFetched } },
              );
            }
            currentLimit = Math.max(1, Math.floor(currentLimit / 2));
            minPageLimitUsed = Math.min(minPageLimitUsed, currentLimit);
            halveRetries += 1;
            continue;
          }
          throw new Error(
            `[replica-audit] overseer_board_list 失败：${JSON.stringify(listRes.structuredContent.error)}`,
          );
        }
        halveRetries = 0;
        pagesFetched += 1;
        const listData = listRes.structuredContent.data as {
          readonly runs?: ReadonlyArray<{ readonly runId?: string }>;
          readonly cases?: ReadonlyArray<{ readonly caseId?: string }>;
          readonly nextCursor?: string | null;
          readonly casesNextCursor?: string | null;
          readonly workersSource?: unknown;
          readonly workersStatus?: unknown;
          readonly workerWarnings?: unknown;
        };
        if (pagesFetched === 1) {
          workersSource = typeof listData.workersSource === 'string' ? listData.workersSource : null;
          workersStatus = typeof listData.workersStatus === 'string' ? listData.workersStatus : null;
          workerWarnings = Array.isArray(listData.workerWarnings)
            ? listData.workerWarnings.map((w) => String(w))
            : [];
        }
        if (!runsDone) {
          for (const r of listData.runs ?? []) {
            if (typeof r.runId === 'string') runIds.add(r.runId);
          }
          if (typeof listData.nextCursor === 'string' && listData.nextCursor.length > 0) {
            cursor = listData.nextCursor;
          } else {
            runsDone = true;
            cursor = null;
          }
        }
        if (!casesDone) {
          for (const c of listData.cases ?? []) {
            if (typeof c.caseId === 'string') caseIds.add(c.caseId);
          }
          if (typeof listData.casesNextCursor === 'string' && listData.casesNextCursor.length > 0) {
            casesCursor = listData.casesNextCursor;
          } else {
            casesDone = true;
            casesCursor = null;
          }
        }
        if (runsDone && casesDone) {
          paginationComplete = true;
          break;
        }
      }

      if (!paginationComplete) {
        throw new ContractError(
          ERROR_CODES.TOO_LARGE,
          `[replica-audit] 分页达到上限 maxPages=${maxPages} 仍未扫完（runsDone=${runsDone}, casesDone=${casesDone}），拒绝返回截断报告。`,
          { details: { maxPages, pagesFetched, runsDone, casesDone } },
        );
      }
    } finally {
      await rpc.close();
      try {
        await drainAndStopSidecar(workDataDir, 5_000, isolation, { forceOnBusy: true });
      } catch {
        // 清理临时工作副本 Sidecar
      }
    }

    const workersAfter = captureFileState(workWorkersPath);
    workersJsonUnchanged = fileStatesEqual(workersBefore, workersAfter);
  } finally {
    offlineEnv.cleanup();
    if (fs.existsSync(tempWorkRoot)) {
      try {
        fs.rmSync(tempWorkRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows 句柄延迟释放兜底
      }
    }
  }

  const snapshotAfterMeta = captureDirMeta(safeSnapshotDir);
  const snapshotUnchanged = dirMetaEqual(snapshotBeforeMeta, snapshotAfterMeta);

  return {
    snapshotDir: safeSnapshotDir,
    profile,
    integrityOk,
    integrityMessages,
    legacyRuntimeMissingProfile: legacyCheck.legacyRuntimeMissingProfile,
    runtimeWarnings: legacyCheck.warnings,
    removedStaleFiles,
    snapshotUnchanged,
    workersConfigPresent,
    workersSource,
    workersStatus,
    workerWarnings,
    workersJsonUnchanged,
    paginationComplete,
    pagesFetched,
    minPageLimitUsed,
    sanitizedArtifactPathCount,
    auditedCaseCount: caseIds.size,
    auditedRunCount: runIds.size,
    caseIds: [...caseIds].sort(),
    runIds: [...runIds].sort(),
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const cli = parseReplicaAuditCliOptions(process.argv.slice(2));
  const report = await runReplicaAudit(cli);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  for (const warn of report.runtimeWarnings) {
    process.stderr.write(`[replica-audit:warn] ${warn}\n`);
  }
  if (
    !report.integrityOk ||
    !report.snapshotUnchanged ||
    !report.paginationComplete ||
    report.workerWarnings.length > 0 ||
    !report.workersJsonUnchanged
  ) {
    process.exitCode = 1;
  }
}
