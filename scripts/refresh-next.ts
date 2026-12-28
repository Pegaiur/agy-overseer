// scripts/refresh-next.ts — 物理隔离 next 通道本机刷新入口（硬锁 profile='next'，默认干跑）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERSEER_VERSION, resolvePluginIdentity } from '@ovsr/protocol';
import { assembleRelease, REPO_ROOT } from './build.ts';
import { RELEASE_BUNDLE_FILES, type ReleaseBundleFile } from './bundle-manifest.ts';
import {
  LocalInstallError,
  assertSafeStagingTempDir,
  formatLocalInstallReport,
  parseLocalInstallArgs,
  resolveAndValidateInstallPaths,
  runLocalInstall,
  withInstallerMutex,
  type LocalInstallHooks,
  type LocalInstallResult,
} from './local-install-core.ts';
import { verifyAndLoadReleaseArchive } from './release.ts';

const LOCKED_PROFILE = 'next' as const;

export interface RefreshNextOptions {
  readonly apply?: boolean;
  readonly archivePath?: string;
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

function readBundleDirIntoBuffers(bundleDir: string): Map<ReleaseBundleFile, Buffer> {
  const buffers = new Map<ReleaseBundleFile, Buffer>();
  for (const rel of RELEASE_BUNDLE_FILES) {
    const full = path.join(bundleDir, rel);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new LocalInstallError(
        'SOURCE_BUNDLE_INVALID',
        `暂存源包文件异常（非普通文件或含符号链接）：${full}`,
      );
    }
    buffers.set(rel, fs.readFileSync(full));
  }
  return buffers;
}

/**
 * 执行 next 通道本机刷新：
 * - 硬锁 profile='next'，严禁触碰现役 agy-overseer 目录或数据；
 * - 未传 --archive 时经 assembleRelease 暂存装配并立即读入内存 Buffer 后清理暂存目录；
 * - 传入 --archive 时经 verifyAndLoadReleaseArchive({ profile: 'next' }) 单次读盘验包并直接复用内存字节。
 */
export async function runRefreshNext(options: RefreshNextOptions = {}): Promise<LocalInstallResult> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const homeDir = options.homeDir ?? os.homedir();
  const tempDir = options.tempDir ?? os.tmpdir();
  const identity = resolvePluginIdentity(LOCKED_PROFILE);

  // 先做路径隔离校验，并在源包准备前获取安装器互斥锁（避免并发准备不同版本并依次覆盖）
  const validatedPaths = resolveAndValidateInstallPaths({
    profile: LOCKED_PROFILE,
    targetPluginDir: options.targetPluginDir,
    pluginDataDir: options.pluginDataDir,
    archivePath: options.archivePath,
    homeDir,
    tempDir,
    repoRoot,
    resolveReal: options.hooks?.resolveReal,
  });

  if (!options.archivePath) {
    assertSafeStagingTempDir({
      stagingTempDir: tempDir,
      targetPluginDir: validatedPaths.targetPluginDir,
      pluginDataDir: validatedPaths.pluginDataDir,
      homeDir,
      repoRoot,
      resolveReal: options.hooks?.resolveReal,
    });
  }

  const apply = options.apply ?? false;
  return await withInstallerMutex(validatedPaths.targetPluginDir, apply, async () => {
    let sourceBuffers: ReadonlyMap<ReleaseBundleFile, Buffer>;
    let sourceLabel: string;
    let sourceVersion: string = OVERSEER_VERSION;

    if (options.archivePath) {
      const loaded = verifyAndLoadReleaseArchive({
        archivePath: options.archivePath,
        profile: LOCKED_PROFILE,
        expectedVersion: OVERSEER_VERSION,
        homeDir,
      });
      sourceBuffers = loaded.fileBuffers;
      sourceLabel = `archive:${loaded.archiveName}`;
      sourceVersion = loaded.version;
    } else {
      const stagingRoot = fs.mkdtempSync(path.join(tempDir, 'ovsr-refresh-next-stage-'));
      try {
        const bundleTarget = path.join(stagingRoot, identity.pluginName);
        await assembleRelease({
          profile: LOCKED_PROFILE,
          minify: true,
          targetDir: bundleTarget,
          repoRoot,
        });
        sourceBuffers = readBundleDirIntoBuffers(bundleTarget);
        sourceLabel = 'assembleRelease(profile=next)';
      } finally {
        if (fs.existsSync(stagingRoot)) {
          fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    }

    return await runLocalInstall({
      profile: LOCKED_PROFILE,
      apply,
      ...(apply ? { lockedTargetPluginDir: validatedPaths.targetPluginDir } : {}),
      sourceBuffers,
      sourceLabel,
      sourceVersion,
      archivePath: options.archivePath,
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
      '用法: node scripts/refresh-next.ts [--apply] [--json] [--archive=<next-zip>] [--target-plugin-dir=<dir> --plugin-data=<dir>]',
      '',
      '说明:',
      '  - 硬锁 profile=next，默认干跑（不替换目标插件目录、不发送排空请求、不执行业务写盘）。',
      '  - --target-plugin-dir 与 --plugin-data 必须成对指定或同时省略。',
      '  - 未传 --archive 时实时调用 assembleRelease({ profile: "next" }) 暂存装配并立即清理。',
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
      const result = await runRefreshNext({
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
    const code = err instanceof LocalInstallError ? err.code : 'REFRESH_NEXT_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      console.error(JSON.stringify({ ok: false, profile: LOCKED_PROFILE, diagnosticCode: code, message }, null, 2));
    } else {
      console.error(`[refresh-next] ERROR (${code}): ${message}`);
    }
    process.exitCode = 1;
  }
}
