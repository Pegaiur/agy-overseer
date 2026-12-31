// scripts/release-notes.ts — 从 CHANGELOG.md 提取指定版本发布说明（供 GitHub Release 工作流消费）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isValidSemver } from './version.ts';

const VERSION_HEADING_RE = /^## \[([^\]]+)\](?:\s*-\s*[^\n]+)?\s*$/;
const REFERENCE_LINK_RE = /^\[([^\]]+)\]:\s+(\S+)\s*$/;

export interface ExtractReleaseNotesOptions {
  readonly includeFullChangelogLink?: boolean;
}

/**
 * 从 Keep a Changelog 格式的 CHANGELOG.md 文本中严格提取指定 SemVer 版本的正文。
 * - 缺失、重复或正文为空一律 fail-fast 抛错；
 * - 遇下一版本标题或文末 Markdown 引用链接定义即截断；
 * - 若文末存在对应 `[<version>]: https://...` 引用链接且正文尚未含 Full Changelog，自动附加对比链接。
 */
export function extractChangelogReleaseNotes(
  changelogText: string,
  rawVersion: string,
  options: ExtractReleaseNotesOptions = {},
): string {
  const version = rawVersion.trim().replace(/^v/, '');
  if (!isValidSemver(version)) {
    throw new Error(`版本号不是合法 SemVer：${String(rawVersion)}`);
  }

  const lines = changelogText.replace(/\r\n?/g, '\n').split('\n');
  const referenceLinks = new Map<string, string>();
  for (const line of lines) {
    const linkMatch = REFERENCE_LINK_RE.exec(line);
    if (linkMatch?.[1] && linkMatch[2]) {
      referenceLinks.set(linkMatch[1], linkMatch[2]);
    }
  }

  let matchCount = 0;
  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const headingMatch = VERSION_HEADING_RE.exec(lines[i]!);
    if (headingMatch && headingMatch[1] === version) {
      matchCount += 1;
      startLine = i + 1;
    }
  }

  if (matchCount === 0) {
    throw new Error(`CHANGELOG.md 缺少版本 [${version}] 的发布说明段落。`);
  }
  if (matchCount > 1) {
    throw new Error(`CHANGELOG.md 存在重复的版本 [${version}] 段落（命中 ${matchCount} 处）。`);
  }

  const bodyLines: string[] = [];
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i]!;
    if (VERSION_HEADING_RE.test(line) || REFERENCE_LINK_RE.test(line)) {
      break;
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join('\n').trim();
  if (body.length === 0) {
    throw new Error(`CHANGELOG.md 版本 [${version}] 段落正文为空。`);
  }

  const includeLink = options.includeFullChangelogLink ?? true;
  const compareUrl = referenceLinks.get(version);
  if (
    includeLink &&
    compareUrl &&
    /^https?:\/\//i.test(compareUrl) &&
    !/\*\*Full Changelog\*\*:/i.test(body)
  ) {
    return `${body}\n\n**Full Changelog**: ${compareUrl}\n`;
  }

  return `${body}\n`;
}

function parseCliArgs(argv: readonly string[]): {
  readonly version: string;
  readonly changelogPath: string;
  readonly outputPath: string | null;
} {
  let version = '';
  let changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
  let outputPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length);
    } else if (arg === '--version' && i + 1 < argv.length) {
      version = argv[++i]!;
    } else if (arg.startsWith('--changelog=')) {
      changelogPath = path.resolve(arg.slice('--changelog='.length));
    } else if (arg === '--changelog' && i + 1 < argv.length) {
      changelogPath = path.resolve(argv[++i]!);
    } else if (arg.startsWith('--output=')) {
      outputPath = path.resolve(arg.slice('--output='.length));
    } else if (arg === '--output' && i + 1 < argv.length) {
      outputPath = path.resolve(argv[++i]!);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (!version.trim()) {
    throw new Error('用法：node scripts/release-notes.ts --version=<semver> [--changelog=<path>] [--output=<path>]');
  }

  return { version, changelogPath, outputPath };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const { version, changelogPath, outputPath } = parseCliArgs(process.argv.slice(2));
  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  const notes = extractChangelogReleaseNotes(changelogText, version);
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, notes, 'utf8');
    console.log(
      `[release-notes] OK v${version.trim().replace(/^v/, '')} (${Buffer.byteLength(notes, 'utf8')}B) -> ${outputPath}`,
    );
  } else {
    process.stdout.write(notes);
  }
}
