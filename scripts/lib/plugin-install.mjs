// scripts/lib/plugin-install.mjs — Layer 1：统一静态单层包构建核验、同卷改名切换安装（含失败回滚）、卸载与 L1 安装验收（零 repo-root.json）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { isNetworkPath } from '../../src/shared/paths.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import {
  FORBIDDEN_BUNDLE_PATHS,
  LiveStageError,
  MAX_BOARD_HTML_BYTES,
  PLUGIN_NAME,
  REPO_ROOT,
  STATIC_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES,
  assertInside,
  getPluginsDir,
  getUserHome,
  isPlainObject,
  isReadableNonEmptyRegularFile,
  removeTreeSafe,
  sanitizeErrno,
  sanitizeVersion,
} from './common.mjs';

export const PLUGIN_CONTENT_REQUIRED_PARTS = Object.freeze([
  ['rules', 'AGENTS.md'],
  ['skills', 'overseer', 'SKILL.md'],
  ['skills', 'overseer', 'workers-config.md'],
]);

export const RETIRED_PLUGIN_DIRS = Object.freeze(['agents', 'subagents']);
const TRANSIENT_FS_RETRY_DELAYS_MS = Object.freeze([25, 50, 100, 150]);
const STALE_TEMP_MAX_AGE_MS = 10 * 60 * 1000;
const INSTALL_TEMP_PID_RE = /^\.agy-overseer\.(?:staging|backup)-(\d+)-[0-9a-f]+$/i;

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function isTransientFsLockError(err, includeNotEmpty = false) {
  const code = err?.code;
  return code === 'EPERM' || code === 'EBUSY' || (includeNotEmpty && code === 'ENOTEMPTY');
}

function renameWithRetry(fsImpl, from, to) {
  for (let i = 0; ; i += 1) {
    try {
      fsImpl.renameSync(from, to);
      return;
    } catch (err) {
      if (!isTransientFsLockError(err) || i >= TRANSIENT_FS_RETRY_DELAYS_MS.length) {
        throw err;
      }
      sleepSync(TRANSIENT_FS_RETRY_DELAYS_MS[i]);
    }
  }
}

function removeTreeWithRetry(targetPath, allowedRoot, opts) {
  for (let i = 0; ; i += 1) {
    try {
      removeTreeSafe(targetPath, allowedRoot, opts);
      return;
    } catch (err) {
      if (i > 0 && err?.code === 'ENOENT') {
        return;
      }
      if (!isTransientFsLockError(err, true) || i >= TRANSIENT_FS_RETRY_DELAYS_MS.length) {
        throw err;
      }
      sleepSync(TRANSIENT_FS_RETRY_DELAYS_MS[i]);
    }
  }
}

function removeLinkOrFileSafe(targetPath, allowedRoot, lst, { platform = process.platform, fsImpl = fs } = {}) {
  assertInside(targetPath, allowedRoot, '清理目标', platform);
  if (lst.isSymbolicLink()) {
    try {
      // Windows NTFS 目录联接/目录符号链接优先 rmdirSync，仅摘除链接本身，严禁递归穿透目标目录
      fsImpl.rmdirSync(targetPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
    }
    try {
      fsImpl.unlinkSync(targetPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (typeof fsImpl.rmSync === 'function') {
        fsImpl.rmSync(targetPath, { force: true });
        return;
      }
      throw err;
    }
  }
  try {
    fsImpl.unlinkSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
}

function cleanupStaleInstallTemps(
  pluginsDir,
  {
    platform = process.platform,
    fsImpl = fs,
    nowMs = Date.now(),
    maxAgeMs = STALE_TEMP_MAX_AGE_MS,
    excludeNames = new Set(),
  } = {},
) {
  let entries;
  try {
    entries = fsImpl.readdirSync(pluginsDir);
  } catch {
    return;
  }
  const stagingPrefix = `.${PLUGIN_NAME}.staging-`;
  const backupPrefix = `.${PLUGIN_NAME}.backup-`;
  for (const name of entries) {
    if (excludeNames.has(name)) continue;
    if (!name.startsWith(stagingPrefix) && !name.startsWith(backupPrefix)) continue;
    try {
      const candidate = assertInside(path.join(pluginsDir, name), pluginsDir, '过期临时目录', platform);
      const lst = fsImpl.lstatSync(candidate);
      if (lst.isSymbolicLink()) continue;
      const ageMs = nowMs - lst.mtimeMs;
      const pidMatch = name.match(INSTALL_TEMP_PID_RE);
      const parsedPid = pidMatch ? Number.parseInt(pidMatch[1], 10) : null;
      const isDeadPid = parsedPid !== null && parsedPid !== process.pid && !isPidAlive(parsedPid);
      const isSameProcessLeftover = parsedPid !== null && parsedPid === process.pid;
      const isExpired = Number.isFinite(ageMs) && ageMs >= maxAgeMs;
      if (!isDeadPid && !isSameProcessLeftover && !isExpired) {
        continue;
      }
      if (lst.isDirectory()) {
        removeTreeWithRetry(candidate, pluginsDir, { platform, fsImpl });
      } else {
        fsImpl.unlinkSync(candidate);
      }
    } catch {}
  }
}

export const BUILD_REQUIRED_ARTIFACTS = Object.freeze(
  STATIC_BUNDLE_FILES.map((rel) => ({
    label: `dist/${PLUGIN_NAME}/${rel}`,
    parts: ['dist', PLUGIN_NAME, ...rel.split('/')],
    ...(rel === 'dist/board.html' ? { maxBytesExclusive: MAX_BOARD_HTML_BYTES } : {}),
  })),
);

export const INSTALLED_REQUIRED_FILES = Object.freeze(
  STATIC_RUNTIME_REQUIRED_FILES.map((rel) => ({
    label: rel,
    parts: rel.split('/'),
    ...(rel === 'dist/board.html' ? { maxBytesExclusive: MAX_BOARD_HTML_BYTES } : {}),
  })),
);

export function assertNoRetiredPluginDirs(pluginRootDir, { fsImpl = fs, errorCode, artifactPrefix = '' } = {}) {
  for (const dirName of RETIRED_PLUGIN_DIRS) {
    const artifact = artifactPrefix ? `${artifactPrefix}/${dirName}` : dirName;
    const targetPath = path.join(pluginRootDir, dirName);
    try {
      fsImpl.lstatSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        continue;
      }
      throw new LiveStageError(
        errorCode,
        `检查已退役目录 ${artifact} 时发生文件系统错误。`,
        { artifact, errno: sanitizeErrno(err?.code) },
      );
    }
    throw new LiveStageError(
      errorCode,
      `检测到已退役目录或残留条目（${artifact}），请移除插件内旧版 agents/subagents 定义。`,
      { artifact },
    );
  }
}

export function assertNoForbiddenBundleResidue(bundleRootDir, { fsImpl = fs, errorCode, artifactPrefix = '' } = {}) {
  for (const rel of FORBIDDEN_BUNDLE_PATHS) {
    const artifact = artifactPrefix ? `${artifactPrefix}/${rel}` : rel;
    const targetPath = path.join(bundleRootDir, ...rel.split('/'));
    try {
      fsImpl.lstatSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        continue;
      }
      throw new LiveStageError(
        errorCode,
        `检查禁止残留项 ${artifact} 时发生文件系统错误。`,
        { artifact, errno: sanitizeErrno(err?.code) },
      );
    }
    throw new LiveStageError(
      errorCode,
      `静态包目录包含禁止残留项（${artifact}），请重新执行 pnpm run build。`,
      { artifact },
    );
  }
}

/**
 * 阶段 1：检查统一静态产物目录 dist/agy-overseer/ 十一文件齐备且无废弃残留。
 */
export function checkBuild({
  repoRoot = REPO_ROOT,
  expectedVersion = OVERSEER_VERSION,
  fsImpl = fs,
} = {}) {
  const bundleDir = path.join(repoRoot, 'dist', PLUGIN_NAME);
  for (const item of BUILD_REQUIRED_ARTIFACTS) {
    const fullPath = path.join(repoRoot, ...item.parts);
    if (!isReadableNonEmptyRegularFile(fullPath, { fsImpl, maxBytesExclusive: item.maxBytesExclusive ?? Infinity })) {
      throw new LiveStageError(
        'BUILD_NOT_READY',
        `本地静态构建产物缺失或无效（${item.label}），请先执行 pnpm run build。`,
        { artifact: item.label },
      );
    }
  }

  const manifestPath = path.join(bundleDir, 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new LiveStageError('BUILD_NOT_READY', `静态包清单 dist/${PLUGIN_NAME}/plugin.json JSON 损坏。`, {
      artifact: `dist/${PLUGIN_NAME}/plugin.json`,
    });
  }
  if (
    !isPlainObject(manifest) ||
    manifest.name !== PLUGIN_NAME ||
    manifest.version !== expectedVersion ||
    Object.hasOwn(manifest, 'disabled')
  ) {
    throw new LiveStageError('BUILD_NOT_READY', `静态包清单 dist/${PLUGIN_NAME}/plugin.json 名称、版本或 disabled 字段不合规。`, {
      artifact: `dist/${PLUGIN_NAME}/plugin.json`,
      version: sanitizeVersion(manifest?.version) ?? undefined,
    });
  }

  assertNoRetiredPluginDirs(bundleDir, {
    fsImpl,
    errorCode: 'BUILD_NOT_READY',
    artifactPrefix: `dist/${PLUGIN_NAME}`,
  });
  assertNoForbiddenBundleResidue(bundleDir, {
    fsImpl,
    errorCode: 'BUILD_NOT_READY',
    artifactPrefix: `dist/${PLUGIN_NAME}`,
  });

  return { ok: true, version: manifest.version, bundleDir };
}

function copyDirCleanSafe(
  srcDir,
  dstDir,
  allowedDstRoot,
  { platform = process.platform, fsImpl = fs } = {},
) {
  assertInside(dstDir, allowedDstRoot, '安装目标', platform);
  fsImpl.mkdirSync(dstDir, { recursive: true });

  for (const entry of fsImpl.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const srcLst = fsImpl.lstatSync(srcPath);
    if (srcLst.isSymbolicLink()) {
      throw new LiveStageError('INSTALL_FAILED', '源静态包目录包含符号链接，已拒绝安装。');
    }
    const dstPath = assertInside(path.join(dstDir, entry.name), allowedDstRoot, '安装文件', platform);
    if (srcLst.isDirectory()) {
      copyDirCleanSafe(srcPath, dstPath, allowedDstRoot, { platform, fsImpl });
    } else if (srcLst.isFile()) {
      fsImpl.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * 原地目录同步回退：仅当旧版常驻进程持有 dstDir 自身工作目录句柄导致 Windows rename(dstDir, backupDir) 持续 EBUSY 时使用，
 * 在不改名根槽位的前提下覆写全部静态包文件并清除多余旧目录/旧文件（如 sidecars/、repo-root.json、wait-run.mjs）。
 */
function syncDirInPlaceSafe(srcDir, dstDir, allowedDstRoot, { platform = process.platform, fsImpl = fs } = {}) {
  fsImpl.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fsImpl.readdirSync(srcDir, { withFileTypes: true });
  const keepNames = new Set(srcEntries.map((entry) => entry.name));

  for (const entry of srcEntries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = assertInside(path.join(dstDir, entry.name), allowedDstRoot, '安装文件', platform);
    const srcLst = fsImpl.lstatSync(srcPath);
    if (srcLst.isSymbolicLink()) {
      throw new LiveStageError('INSTALL_FAILED', '源静态包目录包含符号链接，已拒绝安装。');
    }
    let dstLst = null;
    try {
      dstLst = fsImpl.lstatSync(dstPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (srcLst.isDirectory()) {
      if (dstLst && (dstLst.isSymbolicLink() || !dstLst.isDirectory())) {
        removeLinkOrFileSafe(dstPath, allowedDstRoot, dstLst, { platform, fsImpl });
      }
      syncDirInPlaceSafe(srcPath, dstPath, allowedDstRoot, { platform, fsImpl });
    } else if (srcLst.isFile()) {
      if (dstLst && (dstLst.isSymbolicLink() || dstLst.isDirectory())) {
        if (dstLst.isSymbolicLink()) {
          removeLinkOrFileSafe(dstPath, allowedDstRoot, dstLst, { platform, fsImpl });
        } else {
          removeTreeWithRetry(dstPath, allowedDstRoot, { platform, fsImpl });
        }
      }
      fsImpl.copyFileSync(srcPath, dstPath);
    }
  }

  for (const existing of fsImpl.readdirSync(dstDir, { withFileTypes: true })) {
    if (keepNames.has(existing.name)) continue;
    const stalePath = assertInside(path.join(dstDir, existing.name), allowedDstRoot, '清理旧插件残留', platform);
    const staleLst = fsImpl.lstatSync(stalePath);
    if (staleLst.isSymbolicLink() || !staleLst.isDirectory()) {
      removeLinkOrFileSafe(stalePath, allowedDstRoot, staleLst, { platform, fsImpl });
    } else {
      removeTreeWithRetry(stalePath, allowedDstRoot, { platform, fsImpl });
    }
  }
}

/**
 * 阶段 2：直接从静态产物目录 dist/agy-overseer/ 安装至用户插件槽。
 * 采用同卷改名切换（staging → 旧目录暂备 → 切入新目录 → 失败回滚旧目录），不再生成 repo-root.json，
 * 自动随旧目录换出并清理残留的 sidecars/、repo-root.json、setup.mjs、wait-run.mjs。
 */
export function installPlugin({
  repoRoot = REPO_ROOT,
  userHome = getUserHome(),
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  let stagingDir = null;
  let backupDir = null;
  let pluginsDir = null;
  try {
    if (typeof repoRoot !== 'string' || repoRoot.trim().length === 0 || isNetworkPath(repoRoot)) {
      throw new LiveStageError('INSTALL_FAILED', '仓库根目录非法或位于网络路径。');
    }
    const srcBundleDir = path.join(repoRoot, 'dist', PLUGIN_NAME);
    let srcLst;
    try {
      srcLst = fsImpl.lstatSync(srcBundleDir);
    } catch {
      throw new LiveStageError('INSTALL_FAILED', `未找到静态产物目录 dist/${PLUGIN_NAME}，请先执行 pnpm run build。`, {
        artifact: `dist/${PLUGIN_NAME}`,
      });
    }
    if (srcLst.isSymbolicLink() || !srcLst.isDirectory()) {
      throw new LiveStageError('INSTALL_FAILED', `源静态包目录 dist/${PLUGIN_NAME} 非法或为符号链接。`, {
        artifact: `dist/${PLUGIN_NAME}`,
      });
    }
    for (const rel of STATIC_BUNDLE_FILES) {
      const fullPath = path.join(srcBundleDir, ...rel.split('/'));
      const maxBytes = rel === 'dist/board.html' ? MAX_BOARD_HTML_BYTES : Infinity;
      if (!isReadableNonEmptyRegularFile(fullPath, { fsImpl, maxBytesExclusive: maxBytes })) {
        throw new LiveStageError('INSTALL_FAILED', `静态包缺少或损坏必需文件 dist/${PLUGIN_NAME}/${rel}。`, {
          artifact: `dist/${PLUGIN_NAME}/${rel}`,
        });
      }
    }
    assertNoRetiredPluginDirs(srcBundleDir, {
      fsImpl,
      errorCode: 'INSTALL_FAILED',
      artifactPrefix: `dist/${PLUGIN_NAME}`,
    });
    assertNoForbiddenBundleResidue(srcBundleDir, {
      fsImpl,
      errorCode: 'INSTALL_FAILED',
      artifactPrefix: `dist/${PLUGIN_NAME}`,
    });

    pluginsDir = getPluginsDir(userHome);
    fsImpl.mkdirSync(pluginsDir, { recursive: true });
    const dstDir = assertInside(path.join(pluginsDir, PLUGIN_NAME), pluginsDir, '安装目录', platform);
    const token = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    stagingDir = assertInside(path.join(pluginsDir, `.${PLUGIN_NAME}.staging-${token}`), pluginsDir, '安装暂存目录', platform);
    backupDir = assertInside(path.join(pluginsDir, `.${PLUGIN_NAME}.backup-${token}`), pluginsDir, '旧版暂备目录', platform);

    // 0) 顺手清理同父目录下遗留的过期临时 staging/backup 目录（严禁穿透符号链接）
    cleanupStaleInstallTemps(pluginsDir, {
      platform,
      fsImpl,
      excludeNames: new Set([path.basename(stagingDir), path.basename(backupDir)]),
    });

    // 1) 同卷写入 staging 目录
    copyDirCleanSafe(srcBundleDir, stagingDir, stagingDir, { platform, fsImpl });

    // 2) 检查现有安装槽状态；若为普通目录则同卷改名移至 backupDir
    let hadExistingDir = false;
    try {
      const dstLst = fsImpl.lstatSync(dstDir);
      if (dstLst.isSymbolicLink() || !dstLst.isDirectory()) {
        removeLinkOrFileSafe(dstDir, pluginsDir, dstLst, { platform, fsImpl });
      } else {
        hadExistingDir = true;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    let swappedInPlace = false;
    if (hadExistingDir) {
      try {
        renameWithRetry(fsImpl, dstDir, backupDir);
      } catch (moveErr) {
        if (moveErr?.code === 'EBUSY' || moveErr?.code === 'EPERM') {
          syncDirInPlaceSafe(stagingDir, dstDir, dstDir, { platform, fsImpl });
          swappedInPlace = true;
        } else {
          throw moveErr;
        }
      }
    }

    if (!swappedInPlace) {
      // 3) 切入新目录；若失败立即回滚旧目录
      try {
        renameWithRetry(fsImpl, stagingDir, dstDir);
      } catch (swapErr) {
        if (hadExistingDir) {
          try {
            if (fsImpl.existsSync(backupDir)) {
              renameWithRetry(fsImpl, backupDir, dstDir);
            }
          } catch {}
        }
        throw swapErr;
      }

      // 4) 切入成功后尽力清理旧版暂备目录（连带旧残留 sidecars/、repo-root.json、setup.mjs、wait-run.mjs）
      if (hadExistingDir) {
        try {
          removeTreeWithRetry(backupDir, pluginsDir, { platform, fsImpl });
        } catch {}
      }
    }

    return {
      installed: true,
      pluginDir: dstDir,
      bundleDir: srcBundleDir,
    };
  } catch (err) {
    if (err instanceof LiveStageError) {
      throw err;
    }
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      throw new LiveStageError('INSTALL_DENIED', '写入或切换插件安装目录被拒绝，请检查目录权限与执行授权。', {
        errno: err.code,
      });
    }
    throw new LiveStageError('INSTALL_FAILED', '同步安装静态插件目录失败。', {
      errno: sanitizeErrno(err?.code),
    });
  } finally {
    if (stagingDir && pluginsDir) {
      try {
        if (fsImpl.existsSync(stagingDir)) {
          removeTreeWithRetry(stagingDir, pluginsDir, { platform, fsImpl });
        }
      } catch {}
    }
  }
}

/**
 * 阶段 5（L1 只读验收）：核验静态单层目录核心运行文件与 plugin.json / mcp_config.json 有效（不再校验 repo-root.json）。
 */
export function verifyInstall({
  userHome = getUserHome(),
  expectedVersion = OVERSEER_VERSION,
  fsImpl = fs,
} = {}) {
  const installedDirCandidate = path.join(getPluginsDir(userHome), PLUGIN_NAME);
  let realInstalledDir;
  try {
    const st = fsImpl.statSync(installedDirCandidate);
    if (!st.isDirectory()) {
      throw new LiveStageError('INSTALLED_INVALID', '固定用户插件安装路径不是目录。', { artifact: 'plugin.json' });
    }
    realInstalledDir = realpathSafe(installedDirCandidate, { fsImpl });
  } catch (err) {
    if (err instanceof LiveStageError) throw err;
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new LiveStageError('INSTALLED_INVALID', '固定用户插件安装目录不存在。', { artifact: 'plugin.json' });
    }
    throw new LiveStageError('INSTALLED_INVALID', '无法访问固定用户插件安装目录。', {
      artifact: 'plugin.json',
      errno: sanitizeErrno(err?.code),
    });
  }
  if (isNetworkPath(realInstalledDir)) {
    throw new LiveStageError('INSTALLED_INVALID', '已安装插件目录位于网络路径，已拒绝。', { artifact: 'plugin.json' });
  }

  assertNoRetiredPluginDirs(realInstalledDir, {
    fsImpl,
    errorCode: 'INSTALLED_INVALID',
    artifactPrefix: '',
  });
  assertNoForbiddenBundleResidue(realInstalledDir, {
    fsImpl,
    errorCode: 'INSTALLED_INVALID',
    artifactPrefix: '',
  });

  for (const subParts of [['rules'], ['skills'], ['skills', 'overseer'], ['dist'], ['runtime']]) {
    const subPath = path.join(realInstalledDir, ...subParts);
    let subSt;
    try {
      subSt = fsImpl.statSync(subPath);
    } catch {
      throw new LiveStageError('INSTALLED_INVALID', `已安装插件缺少目录 ${subParts.join('/')}。`, {
        artifact: subParts.join('/'),
      });
    }
    if (!subSt.isDirectory()) {
      throw new LiveStageError('INSTALLED_INVALID', `已安装插件路径不是目录 ${subParts.join('/')}。`, {
        artifact: subParts.join('/'),
      });
    }
  }

  for (const item of INSTALLED_REQUIRED_FILES) {
    const fullPath = path.join(realInstalledDir, ...item.parts);
    if (!isReadableNonEmptyRegularFile(fullPath, { fsImpl, maxBytesExclusive: item.maxBytesExclusive ?? Infinity })) {
      throw new LiveStageError('INSTALLED_INVALID', `已安装插件文件缺失、为空或非法（${item.label}）。`, {
        artifact: item.label,
      });
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(path.join(realInstalledDir, 'plugin.json'), 'utf8'));
  } catch {
    throw new LiveStageError('INSTALLED_INVALID', '已安装 plugin.json JSON 损坏。', { artifact: 'plugin.json' });
  }
  if (
    !isPlainObject(manifest) ||
    manifest.name !== PLUGIN_NAME ||
    manifest.version !== expectedVersion ||
    Object.hasOwn(manifest, 'disabled')
  ) {
    throw new LiveStageError('INSTALLED_INVALID', '已安装 plugin.json 名称、版本或 disabled 字段不合规。', {
      artifact: 'plugin.json',
      version: sanitizeVersion(manifest?.version) ?? undefined,
    });
  }

  let mcpCfg;
  try {
    mcpCfg = JSON.parse(fsImpl.readFileSync(path.join(realInstalledDir, 'mcp_config.json'), 'utf8'));
  } catch {
    throw new LiveStageError('INSTALLED_INVALID', '已安装 mcp_config.json JSON 损坏。', {
      artifact: 'mcp_config.json',
    });
  }
  const overseerServer = mcpCfg?.mcpServers?.overseer;
  const toolsCfg = overseerServer?.tools;
  const waitToolCfg = toolsCfg?.overseer_wait;
  const submitWaitToolCfg = toolsCfg?.overseer_submit_wait;
  const toolNames = isPlainObject(toolsCfg) ? Object.keys(toolsCfg).sort() : [];
  const validWaitToolCfg =
    isPlainObject(waitToolCfg) &&
    Object.keys(waitToolCfg).join(',') === 'background' &&
    waitToolCfg.background === 'always';
  const validSubmitWaitToolCfg =
    isPlainObject(submitWaitToolCfg) &&
    Object.keys(submitWaitToolCfg).join(',') === 'background' &&
    submitWaitToolCfg.background === 'always';
  if (
    !isPlainObject(mcpCfg) ||
    !isPlainObject(mcpCfg.mcpServers) ||
    !isPlainObject(overseerServer) ||
    overseerServer.command !== 'node' ||
    !Array.isArray(overseerServer.args) ||
    overseerServer.args.length !== 3 ||
    overseerServer.args[0] !== '${PLUGIN_ROOT}/runtime/run-mcp.mjs' ||
    overseerServer.args[1] !== '--plugin-root=${PLUGIN_ROOT}' ||
    overseerServer.args[2] !== '--plugin-data=${PLUGIN_DATA}' ||
    overseerServer.timeoutSeconds !== 660 ||
    !isPlainObject(toolsCfg) ||
    toolNames.join(',') !== 'overseer_submit_wait,overseer_wait' ||
    !validWaitToolCfg ||
    !validSubmitWaitToolCfg
  ) {
    throw new LiveStageError('INSTALLED_INVALID', '已安装 mcp_config.json 的 overseer 启动声明、timeoutSeconds(660) 或工具后台策略不符。', {
      artifact: 'mcp_config.json',
    });
  }

  return {
    ok: true,
    version: manifest.version,
    installedDir: realInstalledDir,
    installedWrapper: path.join(realInstalledDir, 'runtime', 'run-mcp.mjs'),
  };
}

export function uninstallPlugin({
  userHome = getUserHome(),
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const pluginsDir = getPluginsDir(userHome);
  const dstDir = assertInside(path.join(pluginsDir, PLUGIN_NAME), pluginsDir, '卸载目录', platform);
  try {
    const lst = fsImpl.lstatSync(dstDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      removeLinkOrFileSafe(dstDir, pluginsDir, lst, { platform, fsImpl });
    } else {
      removeTreeWithRetry(dstDir, pluginsDir, { platform, fsImpl });
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  return { uninstalled: true, pluginDir: dstDir };
}
