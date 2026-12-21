// scripts/version.mjs — 零外部依赖版本号单一真相源校验、同步与 Conventional Commits 自动推算工具。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// 严格 SemVer 2.0.0（拒绝前导零、空 prerelease 段与 +build 元数据，为 scripts/deploy.mjs sanitizeVersion 的严格子集）
const SEMVER_BODY =
  '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?';
export const SEMVER_RE = new RegExp(`^${SEMVER_BODY}$`);

const OVERSEER_VERSION_DECL_RE = /^(export\s+const\s+OVERSEER_VERSION\s*=\s*)(['"])([^'"]*)\2(\s*;)/gm;
const DESC_VERSION_PREFIX_RE = new RegExp(`^v(${SEMVER_BODY}) `);
const BREAKING_HEADER_RE = /^[A-Za-z][A-Za-z0-9-]*(?:\([^)]+\))?!:/;
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE:/m;
const FEAT_HEADER_RE = /^feat(?:\([^)]+\))?:/i;
const TYPE_HEADER_RE = /^([a-zA-Z]+)(?:\([^)]+\))?:/;
const KNOWN_TYPES = new Set(['fix', 'refactor', 'perf', 'revert', 'docs', 'test', 'chore']);
const EXPLICIT_BUMPS = new Set(['patch', 'minor', 'major']);

export function parseSemver(version) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`非法 SemVer 版本号：${String(version)}（须为严格 X.Y.Z[-prerelease]，禁止前导零与 +build）`);
  }
  const dashIdx = version.indexOf('-');
  const core = dashIdx === -1 ? version : version.slice(0, dashIdx);
  const prerelease = dashIdx === -1 ? null : version.slice(dashIdx + 1);
  const [major, minor, patch] = core.split('.').map((n) => Number.parseInt(n, 10));
  return { major, minor, patch, prerelease };
}

function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const pa = a.split('.');
  const pb = b.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const ia = pa[i];
    const ib = pb[i];
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba === bb) continue;
      return ba < bb ? -1 : 1;
    }
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

export function computeNextVersion(currentVersion, bump) {
  const parsed = parseSemver(currentVersion);
  if (bump === 'none') return currentVersion;
  if (bump === 'patch') {
    if (parsed.prerelease !== null) return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  }
  if (bump === 'minor') {
    if (parsed.prerelease !== null && parsed.patch === 0) {
      return `${parsed.major}.${parsed.minor}.0`;
    }
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  if (bump === 'major') {
    if (parsed.prerelease !== null && parsed.minor === 0 && parsed.patch === 0) {
      return `${parsed.major}.0.0`;
    }
    return `${parsed.major + 1}.0.0`;
  }
  throw new Error(`未知版本递进类型：${String(bump)}`);
}

function getManagedPaths(repoRoot) {
  return {
    packageJson: path.join(repoRoot, 'package.json'),
    primitivesMjs: path.join(repoRoot, 'src', 'shared', 'primitives.mjs'),
    pluginJson: path.join(repoRoot, 'plugin', 'plugin.json'),
  };
}

function readJsonFile(filePath, label) {
  const raw = fs.readFileSync(filePath, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} JSON 解析失败：${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} 顶层必须为 JSON 对象`);
  }
  return { raw, data };
}

function serializeJsonPreservingFormat(raw, data) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = raw.match(/^([ \t]+)"/m);
  const indent = indentMatch ? indentMatch[1] : '  ';
  const hasTrailingNewline = /\r?\n$/.test(raw);
  const body = JSON.stringify(data, null, indent).replace(/\n/g, eol);
  return hasTrailingNewline ? `${body}${eol}` : body;
}

function findOverseerVersionMatches(src) {
  OVERSEER_VERSION_DECL_RE.lastIndex = 0;
  return Array.from(src.matchAll(OVERSEER_VERSION_DECL_RE));
}

function runGit(repoRoot, args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    if (allowFail) return { ok: false, stdout: '', stderr: res.error.message };
    throw new Error(`执行 git ${args.join(' ')} 失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    if (allowFail) return { ok: false, stdout: res.stdout || '', stderr: (res.stderr || '').trim() };
    throw new Error(`git ${args.join(' ')} 退出码 ${res.status}：${(res.stderr || res.stdout || '').trim()}`);
  }
  return { ok: true, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function readPackageVersionAtCommit(repoRoot, commitRef) {
  const res = runGit(repoRoot, ['show', `${commitRef}:package.json`], { allowFail: true });
  if (!res.ok) return undefined;
  try {
    const obj = JSON.parse(res.stdout);
    return typeof obj?.version === 'string' ? obj.version : undefined;
  } catch {
    return undefined;
  }
}

export function classifyCommit({ subject = '', body = '' }) {
  const cleanSubject = String(subject).trim();
  const normalizedBody = String(body).replace(/\r\n/g, '\n');
  const isBreaking =
    BREAKING_HEADER_RE.test(cleanSubject) ||
    BREAKING_FOOTER_RE.test(cleanSubject) ||
    BREAKING_FOOTER_RE.test(normalizedBody);
  if (isBreaking) {
    return { category: 'breaking' };
  }
  if (FEAT_HEADER_RE.test(cleanSubject)) {
    return { category: 'feat' };
  }
  const typeMatch = cleanSubject.match(TYPE_HEADER_RE);
  if (typeMatch) {
    const lowerType = typeMatch[1].toLowerCase();
    if (KNOWN_TYPES.has(lowerType)) {
      return { category: lowerType };
    }
  }
  return { category: 'other' };
}

export function planBumpFromCommits(commits) {
  const categories = {
    breaking: 0,
    feat: 0,
    fix: 0,
    refactor: 0,
    perf: 0,
    revert: 0,
    docs: 0,
    test: 0,
    chore: 0,
    other: 0,
  };
  const classified = commits.map((commit) => {
    const info = classifyCommit(commit);
    categories[info.category] += 1;
    return {
      hash: commit.hash ? String(commit.hash).slice(0, 7) : '',
      subject: String(commit.subject ?? '').trim(),
      category: info.category,
    };
  });
  let bump = 'none';
  if (commits.length > 0) {
    if (categories.breaking > 0) bump = 'major';
    else if (categories.feat > 0) bump = 'minor';
    else bump = 'patch';
  }
  return { commitCount: commits.length, categories, bump, commits: classified };
}

export function findBaseAnchor(repoRoot, currentVersion) {
  // 优先 ①：HEAD 可达的最新严格 SemVer Tag（vX.Y.Z[-pre]）
  const tagRes = runGit(repoRoot, ['tag', '--merged', 'HEAD', '--list', 'v*']);
  const semverTags = tagRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => tag.startsWith('v') && SEMVER_RE.test(tag.slice(1)))
    .map((tag) => ({ tag, version: tag.slice(1) }));

  if (semverTags.length > 0) {
    semverTags.sort((a, b) => compareSemver(b.version, a.version));
    const latest = semverTags[0];
    const baseCommit = runGit(repoRoot, ['rev-list', '-n', '1', `refs/tags/${latest.tag}`]).stdout.trim();
    return {
      baseSource: 'tag',
      baseRef: latest.tag,
      baseCommit,
      baseVersion: latest.version,
    };
  }

  // 优先 ②：0 Tag 冷启，先校验 HEAD:package.json 与工作区版本一致，避免工作区未提交修改导致误锚定或无谓遍历
  const headVersion = readPackageVersionAtCommit(repoRoot, 'HEAD');
  if (headVersion !== currentVersion) {
    throw new Error(
      `当前仓库无可达 SemVer Tag，且 HEAD:package.json 版本（${String(headVersion)}）与工作区 version（${currentVersion}）不一致（若工作区刚执行过未提交的 bump 或手工改版，请先提交或补打基线 Tag）。`,
    );
  }

  const logRes = runGit(repoRoot, ['log', '--format=%H %P', 'HEAD', '--', 'package.json']);
  const history = logRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash, ...parents] = line.split(/\s+/);
      return { hash, parents };
    });

  for (const { hash, parents } of history) {
    const ver = readPackageVersionAtCommit(repoRoot, hash);
    if (ver !== currentVersion) continue;
    if (parents.length === 0) {
      return {
        baseSource: 'package-json-history',
        baseRef: hash,
        baseCommit: hash,
        baseVersion: currentVersion,
      };
    }
    const parentVersions = parents.map((p) => readPackageVersionAtCommit(repoRoot, p));
    if (parentVersions.every((pv) => pv !== currentVersion)) {
      return {
        baseSource: 'package-json-history',
        baseRef: hash,
        baseCommit: hash,
        baseVersion: currentVersion,
      };
    }
  }

  throw new Error(
    `未能在 Git 历史中找到可达 SemVer Tag，也未找到实际修改 package.json "version" 为 ${currentVersion} 的提交。`,
  );
}

function readCommitsInRange(repoRoot, baseCommit) {
  const res = runGit(repoRoot, ['log', '--format=%H%x1f%s%x1f%b%x1e', `${baseCommit}..HEAD`]);
  if (!res.stdout.trim()) return [];
  return res.stdout
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash = '', subject = '', body = ''] = record.split('\x1f');
      return { hash, subject, body };
    });
}

function prepareManagedWrites(repoRoot, targetVersion, { includePackageJson = false } = {}) {
  if (typeof targetVersion !== 'string' || !SEMVER_RE.test(targetVersion)) {
    throw new Error(`目标版本号无效：${String(targetVersion)}（须为严格 X.Y.Z[-prerelease]，禁止前导零与 +build）`);
  }

  const paths = getManagedPaths(repoRoot);
  const writes = [];
  const updatedFiles = [];
  const unchangedFiles = [];

  if (includePackageJson) {
    const { raw: rawPkg, data: pkg } = readJsonFile(paths.packageJson, 'package.json');
    if (pkg.version !== targetVersion) {
      const nextPkg = serializeJsonPreservingFormat(rawPkg, { ...pkg, version: targetVersion });
      writes.push({ filePath: paths.packageJson, content: nextPkg });
      updatedFiles.push('package.json');
    } else {
      unchangedFiles.push('package.json');
    }
  }

  // src/shared/primitives.mjs
  const rawPrimitives = fs.readFileSync(paths.primitivesMjs, 'utf8');
  const matches = findOverseerVersionMatches(rawPrimitives);
  if (matches.length !== 1) {
    throw new Error(`src/shared/primitives.mjs 中 OVERSEER_VERSION 导出声明应恰好出现 1 次，实际 ${matches.length} 次。`);
  }
  if (matches[0][3] !== targetVersion) {
    const nextPrimitives = rawPrimitives.replace(
      OVERSEER_VERSION_DECL_RE,
      (_, p1, q, _v, p4) => `${p1}${q}${targetVersion}${q}${p4}`,
    );
    writes.push({ filePath: paths.primitivesMjs, content: nextPrimitives });
    updatedFiles.push('src/shared/primitives.mjs');
  } else {
    unchangedFiles.push('src/shared/primitives.mjs');
  }

  // plugin/plugin.json
  const { raw: rawPlugin, data: pluginData } = readJsonFile(paths.pluginJson, 'plugin/plugin.json');
  if (typeof pluginData.description !== 'string') {
    throw new Error('plugin/plugin.json 缺少字符串类型 description 字段。');
  }
  const nextDescription = DESC_VERSION_PREFIX_RE.test(pluginData.description)
    ? pluginData.description.replace(DESC_VERSION_PREFIX_RE, `v${targetVersion} `)
    : `v${targetVersion} ${pluginData.description}`;

  if (pluginData.version !== targetVersion || pluginData.description !== nextDescription) {
    const nextPluginData = { ...pluginData, version: targetVersion, description: nextDescription };
    const nextPlugin = serializeJsonPreservingFormat(rawPlugin, nextPluginData);
    writes.push({ filePath: paths.pluginJson, content: nextPlugin });
    updatedFiles.push('plugin/plugin.json');
  } else {
    unchangedFiles.push('plugin/plugin.json');
  }

  return { writes, updatedFiles, unchangedFiles };
}

function commitWrites(writes, dryRun) {
  if (dryRun) return;
  for (const { filePath, content } of writes) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

/**
 * 只读校验三份受管文件版本号与 plugin.json description 前缀严格一致且符合 SemVer 正则。
 */
export function checkVersionSync(repoRoot = REPO_ROOT) {
  const paths = getManagedPaths(repoRoot);
  const errors = [];
  let pkgVersion = null;
  let primitivesVersion = null;
  let pluginVersion = null;
  let descriptionPrefix = null;

  try {
    const { data } = readJsonFile(paths.packageJson, 'package.json');
    if (typeof data.version !== 'string') {
      errors.push('package.json 缺少字符串类型 version 字段。');
    } else if (!SEMVER_RE.test(data.version)) {
      errors.push(`package.json version "${data.version}" 不符合 SemVer 规则（禁止前导零、+build 与空白字符）。`);
    } else {
      pkgVersion = data.version;
    }
  } catch (err) {
    errors.push(err.message);
  }

  try {
    const src = fs.readFileSync(paths.primitivesMjs, 'utf8');
    const matches = findOverseerVersionMatches(src);
    if (matches.length !== 1) {
      errors.push(`src/shared/primitives.mjs 中 OVERSEER_VERSION 导出声明应恰好出现 1 次，实际 ${matches.length} 次。`);
    } else {
      primitivesVersion = matches[0][3];
      if (!SEMVER_RE.test(primitivesVersion)) {
        errors.push(`src/shared/primitives.mjs OVERSEER_VERSION "${primitivesVersion}" 不符合 SemVer 规则。`);
      } else if (pkgVersion && primitivesVersion !== pkgVersion) {
        errors.push(`src/shared/primitives.mjs OVERSEER_VERSION="${primitivesVersion}" 与 package.json version="${pkgVersion}" 不一致。`);
      }
    }
  } catch (err) {
    errors.push(`读取 src/shared/primitives.mjs 失败：${err.message}`);
  }

  try {
    const { data } = readJsonFile(paths.pluginJson, 'plugin/plugin.json');
    if (typeof data.version !== 'string') {
      errors.push('plugin/plugin.json 缺少字符串类型 version 字段。');
    } else {
      pluginVersion = data.version;
      if (!SEMVER_RE.test(pluginVersion)) {
        errors.push(`plugin/plugin.json version "${pluginVersion}" 不符合 SemVer 规则。`);
      } else if (pkgVersion && pluginVersion !== pkgVersion) {
        errors.push(`plugin/plugin.json version="${pluginVersion}" 与 package.json version="${pkgVersion}" 不一致。`);
      }
    }
    if (typeof data.description !== 'string') {
      errors.push('plugin/plugin.json 缺少字符串类型 description 字段。');
    } else {
      const prefixMatch = data.description.match(DESC_VERSION_PREFIX_RE);
      descriptionPrefix = prefixMatch ? `v${prefixMatch[1]}` : null;
      if (pkgVersion && !data.description.startsWith(`v${pkgVersion} `)) {
        errors.push(
          `plugin/plugin.json description 开头前缀应为 "v${pkgVersion} "，实际为 ${JSON.stringify(data.description.slice(0, 24))}。`,
        );
      } else if (!pkgVersion && !prefixMatch) {
        errors.push('plugin/plugin.json description 缺少合法 "v<semver> " 开头前缀。');
      }
    }
  } catch (err) {
    errors.push(err.message);
  }

  return {
    ok: errors.length === 0,
    version: pkgVersion,
    errors,
    files: {
      packageJson: { path: paths.packageJson, version: pkgVersion },
      primitivesMjs: { path: paths.primitivesMjs, version: primitivesVersion },
      pluginJson: { path: paths.pluginJson, version: pluginVersion, descriptionPrefix },
    },
  };
}

/**
 * 以 package.json.version（或显式传入的合法 version）两阶段同步 primitives.mjs 与 plugin.json。
 */
export function syncVersions(repoRoot = REPO_ROOT, { version = null, dryRun = false } = {}) {
  const paths = getManagedPaths(repoRoot);
  let targetVersion = version;
  if (targetVersion === null || targetVersion === undefined) {
    const { data: pkg } = readJsonFile(paths.packageJson, 'package.json');
    targetVersion = pkg.version;
  }
  const { writes, updatedFiles, unchangedFiles } = prepareManagedWrites(repoRoot, targetVersion, {
    includePackageJson: false,
  });
  commitWrites(writes, dryRun);
  return { ok: true, version: targetVersion, dryRun, updatedFiles, unchangedFiles };
}

/**
 * 只读预览基于 Git 基准与 Conventional Commits 的版本号推算结果。
 */
export function planVersion(repoRoot = REPO_ROOT) {
  const paths = getManagedPaths(repoRoot);
  const { data: pkg } = readJsonFile(paths.packageJson, 'package.json');
  if (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new Error(`package.json version "${String(pkg.version)}" 不符合 SemVer 规则。`);
  }
  const currentVersion = pkg.version;
  const anchor = findBaseAnchor(repoRoot, currentVersion);
  const rawCommits = readCommitsInRange(repoRoot, anchor.baseCommit);
  const summary = planBumpFromCommits(rawCommits);
  const nextVersion =
    summary.bump === 'none' ? currentVersion : computeNextVersion(anchor.baseVersion, summary.bump);
  const notes = [];

  if (anchor.baseSource !== 'tag') {
    const shortHash = anchor.baseCommit.slice(0, 7);
    notes.push(
      `当前仓库无可达 SemVer Tag（0 Tag 冷启），已回退到实际修改 package.json "version" 为 ${currentVersion} 的提交 ${shortHash} 作为基准。`,
    );
    notes.push(
      `建议补打基线 Tag：git tag -a v${currentVersion} ${shortHash} -m "release: v${currentVersion}"`,
    );
  } else if (anchor.baseVersion !== currentVersion) {
    notes.push(
      `注意：基准 Tag ${anchor.baseRef} (${anchor.baseVersion}) 与当前 package.json version (${currentVersion}) 不一致，执行 auto bump 前请先对齐或补打 Tag。`,
    );
  }

  return {
    currentVersion,
    baseSource: anchor.baseSource,
    baseRef: anchor.baseRef,
    baseCommit: anchor.baseCommit,
    baseVersion: anchor.baseVersion,
    commitCount: summary.commitCount,
    categories: summary.categories,
    bump: summary.bump,
    nextVersion,
    commits: summary.commits,
    notes,
  };
}

/**
 * 执行版本号递进（auto|patch|minor|major|<X.Y.Z[-pre]>），两阶段写盘，不执行 git commit/tag/push。
 */
export function bumpVersion(repoRoot = REPO_ROOT, target = 'auto', { dryRun = false } = {}) {
  const paths = getManagedPaths(repoRoot);
  const { data: pkg } = readJsonFile(paths.packageJson, 'package.json');
  if (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new Error(`package.json version "${String(pkg.version)}" 不符合 SemVer 规则。`);
  }
  const currentVersion = pkg.version;
  let plan = null;
  let bumpKind = target;
  let nextVersion;

  if (target === 'auto') {
    plan = planVersion(repoRoot);
    bumpKind = plan.bump;
    if (plan.bump === 'none') {
      return {
        ok: true,
        changed: false,
        dryRun,
        bump: 'none',
        currentVersion,
        nextVersion: currentVersion,
        updatedFiles: [],
        unchangedFiles: [],
        plan,
      };
    }
    if (plan.baseSource === 'tag' && plan.baseVersion !== currentVersion) {
      throw new Error(
        `基准 Tag ${plan.baseRef}（${plan.baseVersion}）与当前 package.json version（${currentVersion}）不一致，拒绝自动推算以防误降级或重复递进；请先补打匹配 Tag 或显式指定目标版本。`,
      );
    }
    if (compareSemver(plan.nextVersion, currentVersion) < 0) {
      throw new Error(
        `自动推算结果 ${plan.nextVersion} 低于当前版本 ${currentVersion}，已中止写入。`,
      );
    }
    nextVersion = plan.nextVersion;
  } else if (EXPLICIT_BUMPS.has(target)) {
    nextVersion = computeNextVersion(currentVersion, target);
  } else if (SEMVER_RE.test(target)) {
    bumpKind = 'explicit';
    nextVersion = target;
  } else {
    throw new Error(`无效的 bump 参数 "${target}"：仅支持 auto | patch | minor | major | <X.Y.Z[-pre]>`);
  }

  const { writes, updatedFiles, unchangedFiles } = prepareManagedWrites(repoRoot, nextVersion, {
    includePackageJson: true,
  });
  commitWrites(writes, dryRun);

  return {
    ok: true,
    changed: updatedFiles.length > 0,
    dryRun,
    bump: bumpKind,
    currentVersion,
    nextVersion,
    updatedFiles,
    unchangedFiles,
    plan,
    suggestedTagCommand: `git tag -a v${nextVersion} -m "release: v${nextVersion}"`,
    docReviewHint: '请人工复核静态文档（如 README.md、INSTALL.md、docs/impl-contract.md）中的版本号与历史回退说明，再自行提交与打 Tag。',
  };
}

function formatPlanText(plan) {
  const refDisplay = plan.baseSource === 'tag' ? plan.baseRef : plan.baseRef.slice(0, 7);
  const catSummary = Object.entries(plan.categories)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${key}=${count}`)
    .join(', ');
  const lines = [
    `当前版本：${plan.currentVersion}`,
    `基准来源：${plan.baseSource}（${refDisplay}，基线版本 ${plan.baseVersion}）`,
    `新增提交：${plan.commitCount}${catSummary ? `（${catSummary}）` : ''}`,
    `推算递进：${plan.bump}`,
    `目标版本：${plan.nextVersion}`,
  ];
  for (const note of plan.notes) {
    lines.push(`提示：${note}`);
  }
  return `${lines.join('\n')}\n`;
}

function parseCliArgs(argv) {
  const [command = '', ...rest] = argv;
  let dryRun = false;
  let json = false;
  let endOfOptions = false;
  const positional = [];
  for (const arg of rest) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg === '--dry-run') dryRun = true;
    else if (!endOfOptions && arg === '--json') json = true;
    else if (!endOfOptions && arg.startsWith('-')) throw new Error(`未知选项：${arg}`);
    else positional.push(arg);
  }
  return { command, dryRun, json, positional };
}

export function runCli(
  argv,
  { repoRoot = REPO_ROOT, stdout = process.stdout, stderr = process.stderr } = {},
) {
  const { command, dryRun, json, positional } = parseCliArgs(argv);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    stdout.write(
      [
        '用法：node scripts/version.mjs <command> [options]',
        '  check                                           只读校验三份受管文件与 description 前缀一致性',
        '  sync [--dry-run]                                按 package.json.version 同步受管文件',
        '  plan [--json]                                   只读预览自动推算结果',
        '  bump [auto|patch|minor|major|<X.Y.Z[-pre]>] [--dry-run] [--json]',
        '                                                  更新版本号并同步受管文件（不自动 commit/tag/push）',
        '',
      ].join('\n'),
    );
    return command ? 0 : 1;
  }

  if (command === 'check') {
    if (positional.length > 0 || dryRun || json) {
      throw new Error('check 子命令不接受额外参数或选项。');
    }
    const res = checkVersionSync(repoRoot);
    if (!res.ok) {
      stderr.write(`[version] 校验失败：\n- ${res.errors.join('\n- ')}\n`);
      return 1;
    }
    stdout.write(`[version] 校验通过：${res.version}（package.json / primitives.mjs / plugin.json 一致）\n`);
    return 0;
  }

  if (command === 'sync') {
    if (positional.length > 0 || json) {
      throw new Error('sync 子命令仅支持 --dry-run 选项。');
    }
    const res = syncVersions(repoRoot, { dryRun });
    const mode = dryRun ? '（dry-run，未写入）' : '';
    if (res.updatedFiles.length === 0) {
      stdout.write(`[version] 已全部同步为 ${res.version}，无需修改${mode}。\n`);
    } else {
      stdout.write(`[version] 已同步为 ${res.version}${mode}：${res.updatedFiles.join(', ')}\n`);
    }
    return 0;
  }

  if (command === 'plan') {
    if (positional.length > 0 || dryRun) {
      throw new Error('plan 子命令仅支持 --json 选项。');
    }
    const plan = planVersion(repoRoot);
    stdout.write(json ? `${JSON.stringify(plan, null, 2)}\n` : formatPlanText(plan));
    return 0;
  }

  if (command === 'bump') {
    if (positional.length > 1) {
      throw new Error(`bump 子命令最多接受 1 个目标参数，实际收到：${positional.join(' ')}`);
    }
    const target = positional[0] ?? 'auto';
    const res = bumpVersion(repoRoot, target, { dryRun });
    if (json) {
      stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (res.bump === 'none') {
      stdout.write(`[version] 无新提交，保持当前版本 ${res.currentVersion}，未改动文件。\n`);
      return 0;
    }
    const mode = dryRun ? '（dry-run，未写入）' : '';
    const filesText = res.updatedFiles.length > 0 ? res.updatedFiles.join(', ') : '无文件变化';
    stdout.write(
      [
        `[version] ${res.currentVersion} -> ${res.nextVersion}（${res.bump}）${mode}`,
        `受影响文件：${filesText}`,
        `提示：${res.docReviewHint}`,
        `建议 Tag 命令：${res.suggestedTagCommand}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  throw new Error(`未知子命令：${command}`);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
const isMain =
  entryPath.length > 0 &&
  (process.platform === 'win32'
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath);
if (isMain) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[version] 错误：${err.message}\n`);
    process.exitCode = 1;
  }
}
