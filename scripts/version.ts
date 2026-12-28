// scripts/version.ts — SemVer 校验与版本单一权威源 fail-fast 同步校验

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERSEER_VERSION } from '@ovsr/protocol';
import { PLUGIN_JSON_ALLOWED_KEYS } from './bundle-manifest.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

// 严格 SemVer 2.0.0：主/次/修订号与纯数字预发布标识符严禁前导零
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isValidSemver(version: string): boolean {
  return SEMVER_RE.test(version);
}

export interface VersionSyncResult {
  readonly version: string;
  readonly checkedFiles: readonly string[];
  readonly suggestedPrompts: readonly string[];
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

/** 从 plugin/plugin.json 读取并校验规范 suggestedPrompts（唯一真相源）。 */
export function readCanonicalSuggestedPrompts(repoRoot: string = REPO_ROOT): readonly string[] {
  const pluginJsonPath = path.join(repoRoot, 'plugin', 'plugin.json');
  const pluginJson = readJson(pluginJsonPath);
  const prompts = pluginJson['suggestedPrompts'];
  if (
    !Array.isArray(prompts) ||
    prompts.length < 1 ||
    prompts.length > 3 ||
    prompts.some((p) => typeof p !== 'string' || p.trim().length === 0)
  ) {
    throw new Error('plugin/plugin.json suggestedPrompts 必须为 1..3 项非空字符串数组。');
  }
  return [...prompts];
}

/**
 * Fail-fast 校验根 package.json、@ovsr/protocol 常量、plugin/plugin.json 及 7 个子包版本完全同步，
 * 且校验 plugin/plugin.json 无 disabled 字段且 description 以 "v<version> " 开头。
 */
export function checkVersionSync(repoRoot: string = REPO_ROOT): VersionSyncResult {
  const checkedFiles: string[] = [];

  const rootPkgPath = path.join(repoRoot, 'package.json');
  const rootPkg = readJson(rootPkgPath);
  const rootVersion = rootPkg['version'];
  checkedFiles.push('package.json');

  if (typeof rootVersion !== 'string' || !isValidSemver(rootVersion)) {
    throw new Error(`根 package.json 版本号不是合法 SemVer：${String(rootVersion)}`);
  }

  const protocolVersionPath = path.join(repoRoot, 'packages', 'protocol', 'src', 'version.ts');
  const protocolVersionSrc = fs.readFileSync(protocolVersionPath, 'utf8');
  const match = /OVERSEER_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(protocolVersionSrc);
  const protocolFileVersion = match?.[1];
  checkedFiles.push('packages/protocol/src/version.ts');

  if (protocolFileVersion !== rootVersion) {
    throw new Error(
      `packages/protocol/src/version.ts (${String(protocolFileVersion)}) 与根 package.json (${rootVersion}) 不一致。`,
    );
  }
  if (repoRoot === REPO_ROOT && OVERSEER_VERSION !== rootVersion) {
    throw new Error(
      `@ovsr/protocol 导出 OVERSEER_VERSION (${OVERSEER_VERSION}) 与根 package.json (${rootVersion}) 不一致。`,
    );
  }

  const pluginJsonPath = path.join(repoRoot, 'plugin', 'plugin.json');
  const pluginJson = readJson(pluginJsonPath);
  checkedFiles.push('plugin/plugin.json');

  if (pluginJson['version'] !== rootVersion) {
    throw new Error(
      `plugin/plugin.json version (${String(pluginJson['version'])}) 与根 package.json (${rootVersion}) 不一致。`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(pluginJson, 'disabled')) {
    throw new Error('plugin/plugin.json 禁止包含 disabled 字段。');
  }
  const allowedPluginKeys = new Set<string>(PLUGIN_JSON_ALLOWED_KEYS);
  const extraPluginKeys = Object.keys(pluginJson).filter((k) => !allowedPluginKeys.has(k));
  if (extraPluginKeys.length > 0) {
    throw new Error(`plugin/plugin.json 包含未授权顶层键：${extraPluginKeys.join(', ')}`);
  }
  const validatedPrompts = readCanonicalSuggestedPrompts(repoRoot);
  const description = pluginJson['description'];
  const expectedPrefix = `v${rootVersion} `;
  if (typeof description !== 'string' || !description.startsWith(expectedPrefix)) {
    throw new Error(
      `plugin/plugin.json description 必须以 "${expectedPrefix}" 为前缀，当前为：${String(description)}`,
    );
  }

  const packagesDir = path.join(repoRoot, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;
      const pkg = readJson(pkgJsonPath);
      const rel = `packages/${entry.name}/package.json`;
      checkedFiles.push(rel);
      if (pkg['version'] !== rootVersion) {
        throw new Error(`${rel} version (${String(pkg['version'])}) 与根 package.json (${rootVersion}) 不一致。`);
      }
    }
  }

  return {
    version: rootVersion,
    checkedFiles,
    suggestedPrompts: validatedPrompts,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const result = checkVersionSync(REPO_ROOT);
  console.log(
    `[version:check] OK v${result.version} (${result.checkedFiles.length} files synchronized)`,
  );
}
