// scripts/local-install-paths.ts — 本机刷新 CLI 参数解析、路径隔离配对校验、严格锁文件与只读 SQLite 双门禁

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertIsolatedNextDataDir,
  realpathSafe,
  type RealpathResolver,
} from '@ovsr/platform';
import {
  isPluginProfile,
  resolvePluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import { isPathInsideOrEqual, pathsOverlap } from './takeover-helpers.ts';

const CRITICAL_DATA_FILES = [
  'overseer-v4.sqlite',
  'sidecar-runtime.json',
  'sidecar.lock',
] as const;

export class LocalInstallError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'LocalInstallError';
    this.code = code;
    this.details = details;
  }
}

export interface ParsedLocalInstallCli {
  readonly help: boolean;
  readonly apply: boolean;
  readonly json: boolean;
  readonly archivePath?: string;
  readonly targetPluginDir?: string;
  readonly pluginDataDir?: string;
}

export interface DefaultChannelPaths {
  readonly pluginDir: string;
  readonly pluginDataDir: string;
}

export interface ResolvedInstallPaths {
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly isCustomTarget: boolean;
  readonly targetPluginDir: string;
  readonly pluginDataDir: string;
  readonly dbPath: string;
  readonly runtimeStatePath: string;
  readonly lockPath: string;
  readonly archivePath?: string;
}

export interface LockFileData {
  readonly pid: number;
  readonly instanceId: string;
  readonly profile?: PluginProfile;
}

export type LockFileInspection =
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly errorCode: 'EPERM' | 'EACCES'; readonly message: string }
  | { readonly status: 'io_error'; readonly errorCode: string | null; readonly message: string }
  | { readonly status: 'corrupt'; readonly message: string }
  | { readonly status: 'present'; readonly lock: LockFileData };

export interface DbGateResult {
  readonly exists: boolean;
  readonly blockingRuns: readonly { readonly id: string; readonly status: string }[];
}

function extractErrnoCode(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('code' in err)) return null;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

export function resolveDefaultChannelPaths(
  profile: PluginProfile,
  homeDir: string = os.homedir(),
): DefaultChannelPaths {
  const identity = resolvePluginIdentity(profile);
  return {
    pluginDir: path.join(homeDir, '.gemini', 'config', 'plugins', identity.pluginName),
    pluginDataDir: path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', identity.pluginName),
  };
}

/** 严格解析双入口 CLI 参数（拒重复参数、拒 --profile 覆盖、强制自定义路径成对）。 */
export function parseLocalInstallArgs(
  argv: readonly string[],
  _lockedProfile: PluginProfile,
  options: { readonly allowArchive?: boolean } = {},
): ParsedLocalInstallCli {
  const allowArchive = options.allowArchive ?? true;
  let help = false;
  let apply = false;
  let json = false;
  let archivePath: string | undefined;
  let targetPluginDir: string | undefined;
  let pluginDataDir: string | undefined;
  const seen = new Set<string>();

  const claimFlag = (name: string): void => {
    if (seen.has(name)) {
      throw new LocalInstallError('DUPLICATE_CLI_FLAG', `参数 ${name} 不允许重复指定。`);
    }
    seen.add(name);
  };

  const readRequiredValue = (
    flagName: string,
    inline: string | undefined,
    nextArg: string | undefined,
  ): { value: string; consumedNext: boolean } => {
    const raw = inline ?? nextArg;
    if (
      raw === undefined ||
      raw.trim().length === 0 ||
      (inline === undefined && raw.trim().startsWith('-'))
    ) {
      throw new LocalInstallError('MISSING_CLI_VALUE', `参数 ${flagName} 缺少非空路径值。`);
    }
    return { value: raw.trim(), consumedNext: inline === undefined };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      claimFlag('--help');
      help = true;
    } else if (arg === '--apply') {
      claimFlag('--apply');
      apply = true;
    } else if (arg === '--json') {
      claimFlag('--json');
      json = true;
    } else if (arg === '--profile' || arg.startsWith('--profile=')) {
      throw new LocalInstallError('LOCKED_PROFILE', '本入口已硬锁通道，禁止传入 --profile 参数。');
    } else if (arg === '--archive' || arg.startsWith('--archive=')) {
      if (!allowArchive) {
        throw new LocalInstallError('UNSUPPORTED_CLI_FLAG', '当前入口不支持 --archive 参数。');
      }
      claimFlag('--archive');
      const eq = arg.indexOf('=');
      const res = readRequiredValue('--archive', eq === -1 ? undefined : arg.slice(eq + 1), argv[i + 1]);
      archivePath = res.value;
      if (res.consumedNext) i += 1;
    } else if (arg === '--target-plugin-dir' || arg.startsWith('--target-plugin-dir=')) {
      claimFlag('--target-plugin-dir');
      const eq = arg.indexOf('=');
      const res = readRequiredValue('--target-plugin-dir', eq === -1 ? undefined : arg.slice(eq + 1), argv[i + 1]);
      targetPluginDir = res.value;
      if (res.consumedNext) i += 1;
    } else if (arg === '--plugin-data' || arg.startsWith('--plugin-data=')) {
      claimFlag('--plugin-data');
      const eq = arg.indexOf('=');
      const res = readRequiredValue('--plugin-data', eq === -1 ? undefined : arg.slice(eq + 1), argv[i + 1]);
      pluginDataDir = res.value;
      if (res.consumedNext) i += 1;
    } else {
      throw new LocalInstallError('UNKNOWN_CLI_FLAG', `不支持的命令行参数：${arg}`);
    }
  }

  if (Boolean(targetPluginDir) !== Boolean(pluginDataDir)) {
    throw new LocalInstallError(
      'UNPAIRED_CUSTOM_PATHS',
      '--target-plugin-dir 与 --plugin-data 必须成对同时指定或同时省略（禁止单侧指定）。',
    );
  }

  return { help, apply, json, archivePath, targetPluginDir, pluginDataDir };
}

function sameNormalizedPath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = path.resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** 校验目标插件目录、数据目录、归档源与禁区的全部隔离及配对硬约束。 */
export function resolveAndValidateInstallPaths(params: {
  readonly profile: PluginProfile;
  readonly targetPluginDir?: string;
  readonly pluginDataDir?: string;
  readonly archivePath?: string;
  readonly homeDir?: string;
  readonly tempDir?: string;
  readonly repoRoot?: string;
  readonly resolveReal?: RealpathResolver;
}): ResolvedInstallPaths {
  const profile = params.profile;
  const identity = resolvePluginIdentity(profile);
  const resolveReal = params.resolveReal ?? fs.realpathSync.native;
  const homeDir = realpathSafe(params.homeDir ?? os.homedir(), resolveReal);
  const tempDir = realpathSafe(params.tempDir ?? os.tmpdir(), resolveReal);
  const repoRoot = params.repoRoot ? realpathSafe(params.repoRoot, resolveReal) : undefined;

  const hasTarget = Boolean(params.targetPluginDir);
  const hasData = Boolean(params.pluginDataDir);
  if (hasTarget !== hasData) {
    throw new LocalInstallError(
      'UNPAIRED_CUSTOM_PATHS',
      '--target-plugin-dir 与 --plugin-data 必须成对同时指定或同时省略。',
    );
  }

  const ownDefaults = resolveDefaultChannelPaths(profile, homeDir);
  const otherProfile: PluginProfile = profile === 'next' ? 'release' : 'next';
  const otherDefaults = resolveDefaultChannelPaths(otherProfile, homeDir);

  const ownPluginReal = realpathSafe(ownDefaults.pluginDir, resolveReal);
  const ownDataReal = realpathSafe(ownDefaults.pluginDataDir, resolveReal);
  const otherPluginReal = realpathSafe(otherDefaults.pluginDir, resolveReal);
  const otherDataReal = realpathSafe(otherDefaults.pluginDataDir, resolveReal);

  const isCustomTarget = hasTarget && hasData;
  const targetPluginDir = realpathSafe(
    isCustomTarget ? params.targetPluginDir! : ownDefaults.pluginDir,
    resolveReal,
  );
  const pluginDataDir = realpathSafe(
    isCustomTarget ? params.pluginDataDir! : ownDefaults.pluginDataDir,
    resolveReal,
  );
  const archivePath = params.archivePath ? realpathSafe(params.archivePath, resolveReal) : undefined;

  for (const [label, candidate] of [
    ['targetPluginDir', targetPluginDir],
    ['pluginDataDir', pluginDataDir],
  ] as const) {
    if (pathsOverlap(candidate, otherPluginReal) || pathsOverlap(candidate, otherDataReal)) {
      throw new LocalInstallError(
        'CROSS_CHANNEL_PATH',
        `profile=${profile} 严禁使用或重叠对方通道（${otherProfile}）的默认目录：${label}=${candidate}`,
      );
    }
  }

  // 按用途拦截默认目录对调、混配及任意双向子目录包含（禁止将插件写入现役 PLUGIN_DATA 或反向覆盖）
  if (pathsOverlap(targetPluginDir, ownDataReal)) {
    throw new LocalInstallError(
      'DEFAULT_PAIR_MISMATCH',
      `profile=${profile} 目标插件目录不得指向、包含或落入默认数据目录：target=${targetPluginDir} <-> defaultData=${ownDataReal}`,
    );
  }
  if (pathsOverlap(pluginDataDir, ownPluginReal)) {
    throw new LocalInstallError(
      'DEFAULT_PAIR_MISMATCH',
      `profile=${profile} 数据目录不得指向、包含或落入默认插件目录：data=${pluginDataDir} <-> defaultPlugin=${ownPluginReal}`,
    );
  }
  const targetIsOwnDefault = sameNormalizedPath(targetPluginDir, ownPluginReal);
  const dataIsOwnDefault = sameNormalizedPath(pluginDataDir, ownDataReal);
  if (targetIsOwnDefault !== dataIsOwnDefault) {
    throw new LocalInstallError(
      'DEFAULT_PAIR_MISMATCH',
      `profile=${profile} 默认插件目录与默认数据目录必须严格配套使用，禁止与自定义目录混配。`,
    );
  }
  if (!targetIsOwnDefault && pathsOverlap(targetPluginDir, ownPluginReal)) {
    throw new LocalInstallError(
      'DEFAULT_PAIR_MISMATCH',
      `profile=${profile} 自定义目标插件目录不得与默认插件目录重叠或相互包含：${targetPluginDir} <-> ${ownPluginReal}`,
    );
  }
  if (!dataIsOwnDefault && pathsOverlap(pluginDataDir, ownDataReal)) {
    throw new LocalInstallError(
      'DEFAULT_PAIR_MISMATCH',
      `profile=${profile} 自定义数据目录不得与默认数据目录重叠或相互包含：${pluginDataDir} <-> ${ownDataReal}`,
    );
  }

  if (pathsOverlap(targetPluginDir, pluginDataDir)) {
    throw new LocalInstallError(
      'TARGET_DATA_OVERLAP',
      `目标插件目录与 PLUGIN_DATA 不得重叠或相互包含：${targetPluginDir} <-> ${pluginDataDir}`,
    );
  }

  if (archivePath) {
    if (pathsOverlap(archivePath, targetPluginDir) || pathsOverlap(archivePath, pluginDataDir)) {
      throw new LocalInstallError(
        'SOURCE_TARGET_OVERLAP',
        `源归档路径不得与目标插件目录或数据目录重叠：${archivePath}`,
      );
    }
  }

  const baseForbiddenZones: string[] = [
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.hermes'),
    path.join(homeDir, '.gemini', 'config', 'config.json'),
  ].map((p) => realpathSafe(p, resolveReal));
  const forbiddenZones: string[] = repoRoot ? [...baseForbiddenZones, repoRoot] : [...baseForbiddenZones];

  const activeReleaseZones = [
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
    path.join(tempDir, 'agy-overseer-data'),
    path.join(tempDir, 'agy-overseer-worktrees'),
    path.join(tempDir, 'agy-overseer-signals'),
  ].map((p) => realpathSafe(p, resolveReal));

  const targetForbidden = profile === 'next' ? [...forbiddenZones, ...activeReleaseZones] : forbiddenZones;

  for (const [label, candidate] of [
    ['targetPluginDir', targetPluginDir],
    ['pluginDataDir', pluginDataDir],
  ] as const) {
    for (const zone of targetForbidden) {
      if (pathsOverlap(candidate, zone)) {
        throw new LocalInstallError(
          'FORBIDDEN_PATH_OVERLAP',
          `${label} 与受保护路径重叠或相互包含（禁区=${zone}，目标=${candidate}）。`,
        );
      }
    }
  }

  if (archivePath) {
    const releaseOutDir = repoRoot ? realpathSafe(path.join(repoRoot, 'dist', 'release'), resolveReal) : undefined;
    const isInsideRepoReleaseOut =
      releaseOutDir !== undefined &&
      isPathInsideOrEqual(archivePath, releaseOutDir) &&
      !sameNormalizedPath(archivePath, releaseOutDir);

    const archiveForbidden =
      profile === 'next' ? [...baseForbiddenZones, ...activeReleaseZones] : baseForbiddenZones;
    for (const zone of archiveForbidden) {
      if (pathsOverlap(archivePath, zone)) {
        throw new LocalInstallError(
          'FORBIDDEN_SOURCE_PATH',
          `源归档路径不得位于或重叠禁区：${archivePath} <-> ${zone}`,
        );
      }
    }
    // 仓根仅放行 <repoRoot>/dist/release/ 内的发行归档文件，源码目录与仓根其余位置一律拦截
    if (repoRoot && pathsOverlap(archivePath, repoRoot) && !isInsideRepoReleaseOut) {
      throw new LocalInstallError(
        'FORBIDDEN_SOURCE_PATH',
        `源归档路径位于仓内非发行产物目录，已拒绝：${archivePath}`,
      );
    }
  }

  if (profile === 'next') {
    assertIsolatedNextDataDir(pluginDataDir, homeDir, resolveReal, tempDir);
  }

  const dataForbidden = profile === 'next' ? [...forbiddenZones, ...activeReleaseZones] : forbiddenZones;
  for (const fileName of CRITICAL_DATA_FILES) {
    const filePath = path.join(pluginDataDir, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch (err) {
      const code = extractErrnoCode(err);
      if (code === 'ENOENT') continue;
      throw new LocalInstallError(
        'DATA_FILE_INSPECT_FAILED',
        `无法检查数据目录关键文件 ${filePath}（${code ?? 'UNKNOWN'}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const resolvedFile = realpathSafe(filePath, resolveReal);
    if (stat.isSymbolicLink() || !sameNormalizedPath(resolvedFile, filePath)) {
      for (const zone of dataForbidden) {
        if (isPathInsideOrEqual(resolvedFile, zone) || pathsOverlap(resolvedFile, zone)) {
          throw new LocalInstallError(
            'DATA_FILE_SYMLINK_ESCAPE',
            `数据目录关键文件 ${fileName} 通过符号链接/Junction 指向禁区或现役路径：${resolvedFile}`,
          );
        }
      }
      if (profile === 'next') {
        throw new LocalInstallError(
          'DATA_FILE_SYMLINK_REJECTED',
          `next 隔离通道拒绝数据目录关键文件为符号链接/Junction：${filePath} -> ${resolvedFile}`,
        );
      }
    }
  }

  const existingManifestPath = path.join(targetPluginDir, 'plugin.json');
  try {
    const manifestStat = fs.lstatSync(existingManifestPath);
    if (manifestStat.isSymbolicLink()) {
      throw new LocalInstallError(
        'TARGET_SYMLINK_DETECTED',
        `目标目录 plugin.json 不得为符号链接：${existingManifestPath}`,
      );
    }
    if (manifestStat.isFile()) {
      const raw = JSON.parse(fs.readFileSync(existingManifestPath, 'utf8')) as { readonly name?: unknown };
      if (raw?.name !== identity.pluginName) {
        throw new LocalInstallError(
          'CROSS_CHANNEL_TARGET_MANIFEST',
          `目标目录现有 plugin.json 的 name（${String(raw?.name)}）与当前通道期望值（${identity.pluginName}）不一致，拒绝跨通道覆写。`,
        );
      }
    }
  } catch (err) {
    if (err instanceof LocalInstallError) throw err;
    const code = extractErrnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new LocalInstallError(
        'TARGET_MANIFEST_INVALID',
        `无法核验目标目录现有 plugin.json：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    profile,
    pluginName: identity.pluginName,
    isCustomTarget,
    targetPluginDir,
    pluginDataDir,
    dbPath: path.join(pluginDataDir, 'overseer-v4.sqlite'),
    runtimeStatePath: path.join(pluginDataDir, 'sidecar-runtime.json'),
    lockPath: path.join(pluginDataDir, 'sidecar.lock'),
    archivePath,
  };
}

/** 校验 assembleRelease 暂存根 tempDir 不得指向或落入受保护目录、现役数据/插件目录、目标目录或仓根。 */
export function assertSafeStagingTempDir(params: {
  readonly stagingTempDir: string;
  readonly targetPluginDir: string;
  readonly pluginDataDir: string;
  readonly homeDir?: string;
  readonly repoRoot?: string;
  readonly hostTempDir?: string;
  readonly resolveReal?: RealpathResolver;
}): string {
  const resolveReal = params.resolveReal ?? fs.realpathSync.native;
  const resolvedStaging = realpathSafe(params.stagingTempDir, resolveReal);
  const homeDir = realpathSafe(params.homeDir ?? os.homedir(), resolveReal);
  const hostTempDir = realpathSafe(params.hostTempDir ?? os.tmpdir(), resolveReal);

  const overlapForbidden = [
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.hermes'),
    path.join(homeDir, '.gemini', 'config', 'config.json'),
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
    ...(params.repoRoot ? [params.repoRoot] : []),
  ].map((p) => realpathSafe(p, resolveReal));

  for (const zone of overlapForbidden) {
    if (pathsOverlap(resolvedStaging, zone)) {
      throw new LocalInstallError(
        'FORBIDDEN_STAGING_TEMP_DIR',
        `源包暂存目录不得指向或重叠受保护路径（禁区=${zone}，tempDir=${resolvedStaging}）。`,
      );
    }
  }

  // 允许 tempDir 为系统 %TEMP%（即便自定义测试目标也在 %TEMP% 下），仅禁止暂存根本身落入目标插件或数据目录内
  for (const targetZone of [params.targetPluginDir, params.pluginDataDir]) {
    if (isPathInsideOrEqual(resolvedStaging, targetZone)) {
      throw new LocalInstallError(
        'FORBIDDEN_STAGING_TEMP_DIR',
        `源包暂存目录不得位于目标插件或数据目录内（禁区=${targetZone}，tempDir=${resolvedStaging}）。`,
      );
    }
  }

  // 允许系统默认 tmpdir 本身，但禁止传入或落入其下的现役 agy-overseer-* 子目录
  const tempSubdirForbidden = [
    path.join(hostTempDir, 'agy-overseer-data'),
    path.join(hostTempDir, 'agy-overseer-worktrees'),
    path.join(hostTempDir, 'agy-overseer-signals'),
  ].map((p) => realpathSafe(p, resolveReal));

  for (const zone of tempSubdirForbidden) {
    if (isPathInsideOrEqual(resolvedStaging, zone)) {
      throw new LocalInstallError(
        'FORBIDDEN_STAGING_TEMP_DIR',
        `源包暂存目录不得指向现役临时目录（禁区=${zone}，tempDir=${resolvedStaging}）。`,
      );
    }
  }

  return resolvedStaging;
}

/** 严格读取并诊断 sidecar.lock（禁止复用吞错的 readSidecarLockFile）。 */
export function inspectLockFile(lockPath: string): LockFileInspection {
  let rawText: string;
  try {
    rawText = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    const errorCode = extractErrnoCode(err);
    const detail = err instanceof Error ? err.message : String(err);
    if (errorCode === 'ENOENT') {
      return { status: 'absent' };
    }
    if (errorCode === 'EPERM' || errorCode === 'EACCES') {
      return {
        status: 'unreadable',
        errorCode,
        message: `无法读取 sidecar.lock（${errorCode}）：${detail}`,
      };
    }
    return {
      status: 'io_error',
      errorCode,
      message: `读取 sidecar.lock 失败（${errorCode ?? 'UNKNOWN'}）：${detail}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: 'corrupt', message: 'sidecar.lock JSON 解析失败。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'corrupt', message: 'sidecar.lock 格式非法。' };
  }
  const obj = parsed as Record<string, unknown>;
  const pid = obj['pid'];
  const instanceId = obj['instanceId'];
  const profile = obj['profile'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return { status: 'corrupt', message: 'sidecar.lock 缺少合法整数 pid。' };
  }
  if (typeof instanceId !== 'string' || instanceId.trim().length === 0) {
    return { status: 'corrupt', message: 'sidecar.lock 缺少合法 instanceId。' };
  }
  if (profile !== undefined && !isPluginProfile(profile)) {
    return { status: 'corrupt', message: `sidecar.lock 包含非法 profile：${String(profile)}。` };
  }
  return {
    status: 'present',
    lock: {
      pid,
      instanceId,
      ...(profile !== undefined ? { profile } : {}),
    },
  };
}

/**
 * 独立只读 SQLite 门禁（动态 import node:sqlite + readOnly: true + finally 关闭，严禁 openStore 与 immutable=1）：
 * 单条 SQL 同时检出活跃 Run（starting/running/stopping）与未释放 unknown Run。
 */
export async function inspectDbForActiveOrUnknownRuns(
  dbPath: string,
  options: { readonly allowMissing: boolean; readonly previousDbExisted?: boolean },
): Promise<DbGateResult> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dbPath);
  } catch (err) {
    const code = extractErrnoCode(err);
    if (code === 'ENOENT') {
      if (options.previousDbExisted) {
        throw new LocalInstallError(
          'DB_DISAPPEARED_DRIFT',
          `二次门禁检测到账本数据库消失（状态漂移）：${dbPath}`,
        );
      }
      if (!options.allowMissing) {
        throw new LocalInstallError(
          'DB_MISSING_UNEXPECTED',
          `非首次空闲状态缺少账本数据库文件：${dbPath}`,
        );
      }
      return { exists: false, blockingRuns: [] };
    }
    throw new LocalInstallError(
      'DB_UNREADABLE',
      `无法检查账本数据库文件（${code ?? 'UNKNOWN'}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!stat.isFile()) {
    throw new LocalInstallError('DB_NOT_REGULAR_FILE', `账本路径不是普通文件：${dbPath}`);
  }

  const sqliteMod = (await import('node:sqlite')) as unknown as {
    readonly DatabaseSync: new (
      location: string,
      opts?: { readonly readOnly?: boolean },
    ) => { prepare(sql: string): { all(): unknown[] }; close(): void };
  };
  let db: { prepare(sql: string): { all(): unknown[] }; close(): void } | undefined;
  try {
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, status
         FROM runs
         WHERE status IN ('starting', 'running', 'stopping')
            OR (status = 'unknown' AND released_at IS NULL)
         ORDER BY id ASC`,
      )
      .all() as Array<{ readonly id?: unknown; readonly status?: unknown }>;
    const blockingRuns = rows.filter(
      (r): r is { readonly id: string; readonly status: string } =>
        typeof r.id === 'string' && typeof r.status === 'string',
    );
    return { exists: true, blockingRuns };
  } catch (err) {
    throw new LocalInstallError(
      'DB_QUERY_FAILED',
      `只读检查账本数据库失败：${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    db?.close();
  }
}
