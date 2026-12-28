// scripts/install-release.ts — 物理隔离正式通道本机刷新入口（硬锁 profile='release'，仅消费已验包 ZIP，不绑定发版）

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERSEER_VERSION, resolvePluginIdentity } from '@ovsr/protocol';
import { REPO_ROOT } from './build.ts';
import {
  LocalInstallError,
  formatLocalInstallReport,
  parseLocalInstallArgs,
  resolveAndValidateInstallPaths,
  runLocalInstall,
  withInstallerMutex,
  type LocalInstallHooks,
  type LocalInstallResult,
} from './local-install-core.ts';
import { verifyAndLoadReleaseArchive } from './release.ts';

const LOCKED_PROFILE = 'release' as const;

export interface InstallReleaseOptions {
  readonly apply?: boolean;
  readonly archivePath?: string;
  readonly expectedVersion?: string;
  readonly targetPluginDir?: string;
  readonly pluginDataDir?: string;
  readonly homeDir?: string;
  readonly tempDir?: string;
  readonly repoRoot?: string;
  readonly drainRequestTimeoutMs?: number;
  readonly drainWaitTimeoutMs?: number;
  readonly postReleaseSettleMs?: number;
  readonly hooks?: LocalInstallHooks;
}

export function resolveDefaultReleaseArchivePath(
  repoRoot: string = REPO_ROOT,
  version: string = OVERSEER_VERSION,
): string {
  const identity = resolvePluginIdentity(LOCKED_PROFILE);
  return path.join(repoRoot, 'dist', 'release', `${identity.pluginName}-v${version}-win-local.zip`);
}

/**
 * 执行本机正式通道刷新（严格不绑定发版，支持同版本号本地刷新如 v5.6.0 -> v5.6.0）：
 * - 硬锁 profile='release'，仅经 verifyAndLoadReleaseArchive 单次读盘验包并直接复用内存字节。
 */
export async function runInstallRelease(
  options: InstallReleaseOptions = {},
): Promise<LocalInstallResult> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const homeDir = options.homeDir ?? os.homedir();
  const tempDir = options.tempDir ?? os.tmpdir();
  const expectedVersion = options.expectedVersion ?? OVERSEER_VERSION;
  const archivePath = path.resolve(
    options.archivePath ?? resolveDefaultReleaseArchivePath(repoRoot, expectedVersion),
  );

  // 先做路径隔离校验，并在验包前获取安装器互斥锁（避免并发验包不同版本并依次覆盖）
  const validatedPaths = resolveAndValidateInstallPaths({
    profile: LOCKED_PROFILE,
    targetPluginDir: options.targetPluginDir,
    pluginDataDir: options.pluginDataDir,
    archivePath,
    homeDir,
    tempDir,
    repoRoot,
    resolveReal: options.hooks?.resolveReal,
  });

  const apply = options.apply ?? false;
  return await withInstallerMutex(validatedPaths.targetPluginDir, apply, async () => {
    const loaded = verifyAndLoadReleaseArchive({
      archivePath,
      profile: LOCKED_PROFILE,
      expectedVersion,
      homeDir,
    });

    return await runLocalInstall({
      profile: LOCKED_PROFILE,
      apply,
      ...(apply ? { lockedTargetPluginDir: validatedPaths.targetPluginDir } : {}),
      sourceBuffers: loaded.fileBuffers,
      sourceLabel: `archive:${loaded.archiveName}`,
      sourceVersion: loaded.version,
      archivePath,
      targetPluginDir: options.targetPluginDir,
      pluginDataDir: options.pluginDataDir,
      homeDir,
      tempDir,
      repoRoot,
      drainRequestTimeoutMs: options.drainRequestTimeoutMs,
      drainWaitTimeoutMs: options.drainWaitTimeoutMs,
      postReleaseSettleMs: options.postReleaseSettleMs,
      hooks: options.hooks,
    });
  });
}

function printUsage(): void {
  console.log(
    [
      '用法: node scripts/install-release.ts [--apply] [--json] [--archive=<zip>] [--target-plugin-dir=<dir> --plugin-data=<dir>]',
      '',
      '说明:',
      '  - 硬锁 profile=release，仅指本机日常 agy-overseer 通道刷新，严格不绑定版本号递增/CHANGELOG/Tag/GitHub Release。',
      '  - 仅消费经 verifyAndLoadReleaseArchive 校验通过的发行 ZIP（支持同版本号本地刷新），默认干跑。',
      '  - --target-plugin-dir 与 --plugin-data 必须成对指定或同时省略。',
    ].join('\n'),
  );
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  let jsonOutput = false;
  try {
    const cli = parseLocalInstallArgs(process.argv.slice(2), LOCKED_PROFILE, {
      allowArchive: true,
    });
    jsonOutput = cli.json;
    if (cli.help) {
      printUsage();
      process.exitCode = 0;
    } else {
      const result = await runInstallRelease({
        apply: cli.apply,
        archivePath: cli.archivePath,
        targetPluginDir: cli.targetPluginDir,
        pluginDataDir: cli.pluginDataDir,
      });
      if (cli.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatLocalInstallReport(result));
      }
      if (!result.ok) {
        process.exitCode = 1;
      }
    }
  } catch (err) {
    const code = err instanceof LocalInstallError ? err.code : 'INSTALL_RELEASE_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      console.error(JSON.stringify({ ok: false, profile: LOCKED_PROFILE, diagnosticCode: code, message }, null, 2));
    } else {
      console.error(`[install-release] ERROR (${code}): ${message}`);
    }
    process.exitCode = 1;
  }
}
