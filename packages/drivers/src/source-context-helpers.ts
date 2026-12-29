// packages/drivers/src/source-context-helpers.ts — source-context 公共工具（entryPaths 规范化、代理对安全截断、changes 归档校验与渲染）

import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_ENTRY_PATHS,
  MAX_ENTRY_PATH_LENGTH,
  normalizeValidatedEntryPaths,
  type ReviewBasis,
  type WorktreeFilesManifest,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import { resolveAnchoredRunArchiveDirReadOnly } from './run-archive-path.ts';
import {
  assertSafeGitRelPath,
  extractDiffSectionPaths,
  truncateUtf8Safe,
} from './worktree-diff-parse.ts';
import {
  excerptHeadTailUtf8Safe,
  readHeadTailBoundedUtf8FileSync,
} from './text-excerpt.ts';

export { MAX_ENTRY_PATHS, MAX_ENTRY_PATH_LENGTH };
export const MAX_REPLY_REPORT_BYTES = 16_384;
export const MAX_REPLIES_TOTAL_CHARS = 24_576;
export const MAX_ACP_DEFAULT_REPORT_BYTES = 6_144;
export const MAX_GPT_DEFAULT_REPORT_BYTES = 12_288;
export const MAX_CHANGES_MANIFEST_BYTES = 256 * 1024;
export const MAX_CHANGES_DIFF_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_CHANGES_DIFF_BYTES = 16_384;
export const MAX_CHANGES_ADDED_FILES = 8;
export const MAX_CHANGES_ADDED_FILE_BYTES = 3_072;
export const MAX_CHANGES_ADDED_TOTAL_CHARS = 12_288;

/** 有界读取文件前 maxBytes+4 字节并安全按 UTF-8 截断至 maxBytes，防止超大归档文件耗尽内存。 */
export function readBoundedUtf8FileSync(
  filePath: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly rawSample: Buffer } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const probeBytes = limit + 4;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, probeBytes));
    let totalRead = 0;
    while (totalRead < probeBytes) {
      const n = fs.readSync(fd, buf, totalRead, probeBytes - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const slice = buf.subarray(0, totalRead);
    const exceeded = totalRead > limit;
    const clipped = truncateUtf8Safe(slice.toString('utf8'), limit);
    return {
      text: clipped.text,
      truncated: exceeded || clipped.truncated,
      rawSample: slice,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** 规范化并校验 entryPaths（委托 @ovsr/protocol 单源契约；缺省或空数组返回空数组）。 */
export function normalizeEntryPaths(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return [...(normalizeValidatedEntryPaths(raw) ?? [])];
}

export function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i] !== listB[i]) return false;
  }
  return true;
}

/** UTF-16 单元截断且严守代理对完整性（不切裂高位代理）。 */
export function truncateUtf16Safe(
  text: string,
  maxCodeUnits: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxCodeUnits) {
    return { text, truncated: false };
  }
  let cut = Math.max(0, Math.floor(maxCodeUnits));
  if (cut > 0 && cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut -= 1;
    }
  }
  return { text: text.slice(0, cut), truncated: true };
}

export function isBinaryBuffer(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export interface ParsedChangesArchive {
  readonly ok: true;
  readonly manifest: WorktreeFilesManifest;
  readonly sections: readonly string[];
  readonly gaps: readonly string[];
  readonly completeForAccounting: boolean;
}

export interface FailedChangesArchive {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
}

function resolveAnchoredRunDir(
  runsDir: string,
  runId: string,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly realRunsDir: string; readonly expectedRunDir: string } | FailedChangesArchive {
  const res = resolveAnchoredRunArchiveDirReadOnly(runsDir, runId, platform);
  if (!res.ok) {
    return {
      ok: false,
      reason: res.code === 'escape' ? 'changes_archive_escape' : 'invalid_archive_path',
      message: res.message,
    };
  }
  return { ok: true, realRunsDir: res.realRunsDir, expectedRunDir: res.expectedRunDir };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isValidScopeGapItem(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec['kind'] === 'string' &&
    typeof rec['oldPath'] === 'string' &&
    typeof rec['newPath'] === 'string' &&
    typeof rec['direction'] === 'string'
  );
}

/** 共享锚定、有界读取（<= 256 KiB）并校验 `<expectedRunDir>/files.json` 结构。 */
function readAnchoredFrozenManifest(
  expectedRunDir: string,
  requireAddedFiles: boolean,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly manifest: WorktreeFilesManifest } | FailedChangesArchive {
  const filesPath = path.join(expectedRunDir, 'files.json');
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filesPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, reason: 'changes_archive_missing', message: '缺少冻结变更清单 files.json。' };
    }
    return { ok: false, reason: 'changes_archive_unreadable', message: `无法读取 files.json：${err instanceof Error ? err.message : String(err)}` };
  }
  const realFilesPath = realpathSafe(filesPath);
  if (lstat.isSymbolicLink() || foldPathKey(realFilesPath, platform) !== foldPathKey(filesPath, platform)) {
    return { ok: false, reason: 'changes_archive_escape', message: 'files.json 符号链接逃逸出预期 runDir。' };
  }
  let manifestText: string;
  try {
    const st = fs.statSync(realFilesPath);
    if (!st.isFile()) return { ok: false, reason: 'changes_archive_invalid', message: 'files.json 不是普通文件。' };
    if (st.size > MAX_CHANGES_MANIFEST_BYTES) {
      return { ok: false, reason: 'changes_manifest_too_large', message: `files.json 大小 ${st.size} B 超过上限 ${MAX_CHANGES_MANIFEST_BYTES} B。` };
    }
    const bounded = readBoundedUtf8FileSync(realFilesPath, MAX_CHANGES_MANIFEST_BYTES);
    if (bounded.truncated) {
      return { ok: false, reason: 'changes_manifest_too_large', message: `files.json 超过上限 ${MAX_CHANGES_MANIFEST_BYTES} B。` };
    }
    manifestText = bounded.text;
  } catch (err) {
    return { ok: false, reason: 'changes_archive_unreadable', message: `无法读取 files.json：${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const parsed = JSON.parse(manifestText) as Partial<WorktreeFilesManifest>;
    const addedFilesOk = requireAddedFiles
      ? Array.isArray(parsed?.addedFiles)
      : parsed?.addedFiles === undefined || Array.isArray(parsed.addedFiles);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !isStringArray(parsed.changed) ||
      !isStringArray(parsed.added) ||
      !isStringArray(parsed.deleted) ||
      !isStringArray(parsed.outOfScope) ||
      !addedFilesOk ||
      (parsed.diffTruncated !== undefined && typeof parsed.diffTruncated !== 'boolean') ||
      (parsed.scopeGaps !== undefined &&
        (!Array.isArray(parsed.scopeGaps) || !parsed.scopeGaps.every(isValidScopeGapItem)))
    ) {
      return { ok: false, reason: 'changes_manifest_invalid', message: 'files.json 结构不合法。' };
    }
    return { ok: true, manifest: { ...parsed, addedFiles: parsed.addedFiles ?? [] } as WorktreeFilesManifest };
  } catch {
    return { ok: false, reason: 'changes_manifest_invalid', message: 'files.json JSON 解析失败。' };
  }
}

/** 共享格式化冻结清单 `[变更清单]` 段落（供 changes 与 GPT default 复用）。 */
export function formatFrozenManifestSection(manifest: WorktreeFilesManifest): string {
  const summaryLines = [
    '[变更清单]',
    `- changed (${manifest.changed.length}): ${manifest.changed.join(', ') || '(无)'}`,
    `- added (${manifest.added.length}): ${manifest.added.join(', ') || '(无)'}`,
    `- deleted (${manifest.deleted.length}): ${manifest.deleted.join(', ') || '(无)'}`,
  ];
  if (manifest.outOfScope.length > 0) {
    summaryLines.push(`- outOfScope (${manifest.outOfScope.length}，仅披露路径): ${manifest.outOfScope.join(', ')}`);
  }
  if (manifest.scopeGaps && manifest.scopeGaps.length > 0) {
    summaryLines.push(
      `- scopeGaps (${manifest.scopeGaps.length}): ${manifest.scopeGaps.map((g) => `${g.kind} ${g.oldPath} -> ${g.newPath} (${g.direction})`).join('; ')}`,
    );
  }
  return summaryLines.join('\n');
}

/**
 * 读取并严格校验 `<runsDir>/<runId>` 下的 changes 归档（files.json / diff.patch / added/）：
 * - 严格锚定在 runDir 内，拒绝路径穿越；
 * - 校验清单结构、addedFiles 一一映射及冻结字节一致性；
 * - 绝不暴露作者报告正文、归档物理路径或 evidence；
 * - 仅在零截断、零二进制省略、零预算跳过、零未摘录新增文件且零 scopeGaps 时允许 completeForAccounting=true。
 */
export function loadFrozenChangesSections(input: {
  readonly runsDir: string;
  readonly runId: string;
  readonly omitPatchBody?: boolean;
  readonly allowEmptyWorktree?: boolean;
  readonly platform?: NodeJS.Platform;
}): ParsedChangesArchive | FailedChangesArchive {
  const platform = input.platform ?? process.platform;
  const anchored = resolveAnchoredRunDir(input.runsDir, input.runId, platform);
  if (!anchored.ok) return anchored;
  const { expectedRunDir } = anchored;

  const diffPath = path.join(expectedRunDir, 'diff.patch');
  const expectedAddedRoot = path.join(expectedRunDir, 'added');
  const manifestLoaded = readAnchoredFrozenManifest(expectedRunDir, true, platform);
  if (!manifestLoaded.ok) return manifestLoaded;
  const manifest = manifestLoaded.manifest;

  let diffLstat: fs.Stats;
  try {
    diffLstat = fs.lstatSync(diffPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, reason: 'changes_archive_missing', message: '缺少必要的 changes 归档文件（files.json 或 diff.patch）。' };
    }
    return { ok: false, reason: 'changes_diff_unreadable', message: `无法读取 diff.patch：${err instanceof Error ? err.message : String(err)}` };
  }
  // 严格使用 lstatSync 拦截悬空或越界符号链接，防止逃逸
  if (diffLstat.isSymbolicLink()) {
    return { ok: false, reason: 'changes_archive_escape', message: 'diff.patch 不得为符号链接或逃逸出预期 runDir。' };
  }
  const realDiffPath = realpathSafe(diffPath);
  if (foldPathKey(realDiffPath, platform) !== foldPathKey(diffPath, platform)) {
    return { ok: false, reason: 'changes_archive_escape', message: 'files.json 或 diff.patch 符号链接逃逸出预期 runDir。' };
  }
  try {
    const addedLstat = fs.lstatSync(expectedAddedRoot);
    if (
      addedLstat.isSymbolicLink() ||
      foldPathKey(realpathSafe(expectedAddedRoot), platform) !== foldPathKey(expectedAddedRoot, platform)
    ) {
      return { ok: false, reason: 'changes_archive_escape', message: 'added 目录不得为符号链接或偏离预期 runDir/added。' };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, reason: 'changes_archive_escape', message: '无法核验 added 目录安全性。' };
    }
  }

  // 校验 manifest.added 与 addedFiles 严格一一映射、精确锚定预期物理路径 expectedAddedRoot/<entry.path> 与冻结长度一致性
  const addedSet = new Set(manifest.added);
  const addedFileMap = new Map<string, (typeof manifest.addedFiles)[number]>();
  for (const entry of manifest.addedFiles) {
    if (
      typeof entry.path !== 'string' ||
      typeof entry.frozenPath !== 'string' ||
      typeof entry.bytes !== 'number' ||
      entry.bytes < 0 ||
      addedFileMap.has(entry.path)
    ) {
      return { ok: false, reason: 'changes_manifest_invalid', message: 'addedFiles 元数据非法或重复。' };
    }
    if (!addedSet.has(entry.path)) {
      return {
        ok: false,
        reason: 'changes_manifest_invalid',
        message: `addedFiles 含未声明于 manifest.added 的多余条目：${entry.path}`,
      };
    }
    let safeRel: string;
    try {
      safeRel = assertSafeGitRelPath(entry.path);
    } catch {
      return {
        ok: false,
        reason: 'changes_manifest_invalid',
        message: `addedFiles 路径非法：${entry.path}`,
      };
    }

    const expectedFrozen = path.join(expectedAddedRoot, ...safeRel.split('/'));
    const realFrozen = realpathSafe(entry.frozenPath);
    if (
      !isWithinRootWin(realFrozen, expectedAddedRoot) ||
      foldPathKey(realFrozen, platform) !== foldPathKey(expectedFrozen, platform)
    ) {
      return {
        ok: false,
        reason: 'changes_archive_escape',
        message: `addedFiles 条目未精确锚定到预期物理路径 added/${safeRel}：${entry.path}`,
      };
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(realFrozen);
    } catch {
      return {
        ok: false,
        reason: 'changes_added_missing',
        message: `冻结新增文件缺失：${entry.path}`,
      };
    }
    if (!st.isFile()) {
      return { ok: false, reason: 'changes_added_invalid', message: `冻结新增条目非普通文件：${entry.path}` };
    }
    if (!entry.truncated && st.size !== entry.bytes) {
      return {
        ok: false,
        reason: 'changes_added_size_mismatch',
        message: `冻结新增文件长度不一致：${entry.path}（manifest=${entry.bytes}, actual=${st.size}）`,
      };
    }
    if (entry.truncated && st.size > entry.bytes) {
      return {
        ok: false,
        reason: 'changes_added_size_mismatch',
        message: `截断新增文件实际长度超过声明原始长度：${entry.path}`,
      };
    }
    addedFileMap.set(entry.path, entry);
  }

  // 严格一一映射：manifest.added 中声明的新增文件必须在 addedFiles 中全量覆盖
  for (const relPath of addedSet) {
    if (!addedFileMap.has(relPath)) {
      return {
        ok: false,
        reason: 'changes_added_missing',
        message: `files.json 声明新增文件 ${relPath}，但 addedFiles 缺少对应归档记录。`,
      };
    }
  }

  let diffText: string;
  try {
    const diffSt = fs.statSync(realDiffPath);
    if (!diffSt.isFile()) {
      return { ok: false, reason: 'changes_diff_unreadable', message: 'diff.patch 不是普通文件。' };
    }
    if (diffSt.size > MAX_CHANGES_DIFF_FILE_BYTES) {
      return {
        ok: false,
        reason: 'changes_diff_too_large',
        message: `diff.patch 大小 ${diffSt.size} B 超过安全读取上限 ${MAX_CHANGES_DIFF_FILE_BYTES} B。`,
      };
    }
    diffText = fs.readFileSync(realDiffPath, 'utf8');
  } catch {
    return { ok: false, reason: 'changes_diff_unreadable', message: '无法读取 diff.patch。' };
  }

  // 清单与补丁双向矛盾校验：
  // 1) 有 changed/deleted 却空补丁 -> 阻断（纯新增允许空 diff）；
  // 2) 0/0/0 空清单却含非空补丁 -> 阻断。
  const hasTrackedDelta = manifest.changed.length > 0 || manifest.deleted.length > 0;
  const isZeroManifest =
    manifest.changed.length === 0 &&
    manifest.added.length === 0 &&
    manifest.deleted.length === 0;
  if (hasTrackedDelta && diffText.trim().length === 0) {
    return {
      ok: false,
      reason: 'changes_diff_contradiction',
      message: 'files.json 声明存在 changed/deleted 文件，但 diff.patch 为空。',
    };
  }
  if (isZeroManifest && diffText.trim().length > 0) {
    return {
      ok: false,
      reason: 'changes_diff_contradiction',
      message: 'files.json 为 0/0/0 空变更，但 diff.patch 非空。',
    };
  }
  // 3) 非空 diff.patch 的全部文件段路径必须严格落于 files.json 范围内清单（changed/added/deleted），严禁夹带 outOfScope 或清单外路径
  if (diffText.trim().length > 0) {
    const diffPairs = extractDiffSectionPaths(diffText);
    if (diffPairs.length === 0) {
      return {
        ok: false,
        reason: 'changes_diff_contradiction',
        message: 'diff.patch 非空但无法解析出任何合法 diff --git 文件段。',
      };
    }
    const allowedInManifest = new Set<string>([
      ...manifest.changed,
      ...manifest.added,
      ...manifest.deleted,
    ]);
    const outOfScopeSet = new Set<string>(manifest.outOfScope);
    const coveredPaths = new Set<string>();
    for (const pair of diffPairs) {
      const candidates = pair.oldPath === pair.newPath ? [pair.newPath] : [pair.oldPath, pair.newPath];
      for (const p of candidates) {
        if (outOfScopeSet.has(p) || !allowedInManifest.has(p)) {
          return {
            ok: false,
            reason: 'changes_diff_contradiction',
            message: `diff.patch 包含不在 files.json 范围内清单的路径：${p}`,
          };
        }
        coveredPaths.add(p);
      }
    }
    // 反向覆盖校验：未截断补丁必须覆盖 files.json 声明的全部 changed/deleted 追踪文件，防止漏补丁仍完整记账
    if (!manifest.diffTruncated) {
      for (const expectedPath of [...manifest.changed, ...manifest.deleted]) {
        if (!coveredPaths.has(expectedPath)) {
          return {
            ok: false,
            reason: 'changes_diff_contradiction',
            message: `files.json 声明变更 ${expectedPath} 且未标截断，但 diff.patch 缺失对应文件段。`,
          };
        }
      }
    }
  }

  const sections: string[] = [];
  const gaps: string[] = [];
  let completeForAccounting = true;

  sections.push(formatFrozenManifestSection(manifest));
  if (manifest.scopeGaps && manifest.scopeGaps.length > 0) {
    completeForAccounting = false;
    gaps.push(`存在 ${manifest.scopeGaps.length} 项跨 scope 重命名/复制缺口。`);
  }

  if (manifest.diffTruncated) {
    completeForAccounting = false;
    gaps.push('冻结 diff.patch 已被截断。');
  }

  if (input.omitPatchBody) {
    completeForAccounting = false;
    sections.push('[变更补丁]\n（当前连续会话已包含自产变更，省略补丁与新增文件正文。）');
  } else {
    if (diffText.trim().length > 0) {
      // 检测 Git 二进制补丁省略（Binary files ... differ / GIT binary patch），标记不完整
      if (/^Binary files .+ differ$/m.test(diffText) || /^GIT binary patch$/m.test(diffText)) {
        completeForAccounting = false;
        gaps.push('diff.patch 含二进制文件变更，二进制内容已省略。');
      }
      const clipped = truncateUtf8Safe(diffText, MAX_CHANGES_DIFF_BYTES);
      if (clipped.truncated) {
        completeForAccounting = false;
        gaps.push(`diff 摘录超过 ${MAX_CHANGES_DIFF_BYTES} B 上限已截断。`);
      }
      sections.push(
        `[变更补丁]\n\`\`\`diff\n${clipped.text}\n\`\`\`${clipped.truncated ? '\n（已按字节上限截断）' : ''}`,
      );
    }

    if (manifest.added.length > 0) {
      const addedBlocks: string[] = [];
      const disclosures: string[] = [];
      let totalChars = 0;
      let excerptedCount = 0;

      for (const relPath of manifest.added) {
        const entry = addedFileMap.get(relPath);
        if (!entry) {
          completeForAccounting = false;
          disclosures.push(`- ${relPath}: 未冻结为普通文本文件。`);
          continue;
        }
        if (entry.truncated) {
          completeForAccounting = false;
        }
        if (excerptedCount >= MAX_CHANGES_ADDED_FILES) {
          completeForAccounting = false;
          disclosures.push(`- ${relPath}: 超过最多 ${MAX_CHANGES_ADDED_FILES} 个新增文件摘录上限，已省略。`);
          continue;
        }

        const bounded = readBoundedUtf8FileSync(entry.frozenPath, MAX_CHANGES_ADDED_FILE_BYTES);
        if (isBinaryBuffer(bounded.rawSample)) {
          completeForAccounting = false;
          disclosures.push(`- ${relPath}: 二进制文件（${entry.bytes} B），已省略正文。`);
          continue;
        }

        if (bounded.truncated) {
          completeForAccounting = false;
        }

        const remainingChars = MAX_CHANGES_ADDED_TOTAL_CHARS - totalChars;
        if (remainingChars <= 0) {
          completeForAccounting = false;
          disclosures.push(`- ${relPath}: 超出新增文件总字符预算，已跳过。`);
          continue;
        }

        const charClipped = truncateUtf16Safe(bounded.text, remainingChars);
        if (charClipped.truncated) {
          completeForAccounting = false;
        }

        totalChars += charClipped.text.length;
        excerptedCount += 1;
        const wasTruncated = entry.truncated || bounded.truncated || charClipped.truncated;
        if (wasTruncated) {
          gaps.push(`新增文件 ${relPath} 正文已被截断。`);
        }
        const note = wasTruncated ? '（已截断）' : '';
        addedBlocks.push(`### ${relPath} ${note}\n\`\`\`\n${charClipped.text}\n\`\`\``);
      }

      if (addedBlocks.length > 0 || disclosures.length > 0) {
        const parts = ['[新增文件摘录]', ...addedBlocks];
        if (disclosures.length > 0) {
          parts.push('以下新增文件未完整展示：\n' + disclosures.join('\n'));
          gaps.push('部分新增文件被截断、跳过或因二进制省略。');
        }
        sections.push(parts.join('\n\n'));
      }
    }
  }

  return {
    ok: true,
    manifest,
    sections,
    gaps,
    completeForAccounting,
  };
}

export type GptDefaultFallbackResult =
  | {
      readonly ok: true;
      readonly sections: readonly string[];
      readonly gaps: readonly string[];
      readonly incomplete: boolean;
      readonly completeForAccounting: boolean;
    }
  | { readonly ok: false };

export interface GptDefaultManifestResult {
  readonly status: 'ok' | 'missing' | 'invalid';
  readonly section?: string;
  readonly gaps: readonly string[];
}

/**
 * GPT default 有 report.md 时单次有界读取（<= 256 KiB）并格式化 `<runsDir>/<runId>/files.json`：
 * 锚定物理路径防符号链接逃逸，收集 scopeGaps / diffTruncated 缺口并复用 `[变更清单]` 排版。
 */
export function loadFrozenManifestForGptDefault(input: {
  readonly runsDir: string | undefined;
  readonly runId: string;
  readonly platform?: NodeJS.Platform;
}): GptDefaultManifestResult {
  if (!input.runsDir) return { status: 'missing', gaps: [] };
  const platform = input.platform ?? process.platform;
  const anchored = resolveAnchoredRunDir(input.runsDir, input.runId, platform);
  if (!anchored.ok) return { status: 'invalid', gaps: [anchored.message] };
  const loaded = readAnchoredFrozenManifest(anchored.expectedRunDir, false, platform);
  if (!loaded.ok) {
    return loaded.reason === 'changes_archive_missing'
      ? { status: 'missing', gaps: [] }
      : { status: 'invalid', gaps: [loaded.message] };
  }
  const gaps: string[] = [];
  if (Array.isArray(loaded.manifest.scopeGaps) && loaded.manifest.scopeGaps.length > 0) {
    gaps.push(`上游冻结清单存在 ${loaded.manifest.scopeGaps.length} 项跨 scope 重命名/复制缺口。`);
  }
  if (loaded.manifest.diffTruncated === true) {
    gaps.push('上游冻结 diff.patch 已被截断。');
  }
  return { status: 'ok', section: formatFrozenManifestSection(loaded.manifest), gaps };
}

/** GPT default 无 report.md 时回退检查合规冻结补丁或纯新增归档（§3.2）。 */
export function tryLoadGptDefaultArchiveFallback(input: {
  readonly runsDir: string | undefined;
  readonly runId: string;
  readonly platform?: NodeJS.Platform;
}): GptDefaultFallbackResult {
  if (!input.runsDir) return { ok: false };
  const loaded = loadFrozenChangesSections({
    runsDir: input.runsDir,
    runId: input.runId,
    platform: input.platform,
  });
  if (!loaded.ok) return { ok: false };
  const hasValidDelta =
    loaded.manifest.changed.length > 0 ||
    loaded.manifest.added.length > 0 ||
    loaded.manifest.deleted.length > 0;
  if (!hasValidDelta) return { ok: false };
  return {
    ok: true,
    sections: loaded.sections,
    gaps: loaded.gaps,
    incomplete: !loaded.completeForAccounting,
    completeForAccounting: loaded.completeForAccounting && loaded.gaps.length === 0,
  };
}

export interface ReplyPostLike {
  readonly id?: number;
  readonly fromMember?: string | null;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly masked?: boolean;
  readonly text?: string;
  readonly body?: string;
  readonly reportPath?: string;
  readonly artifactPath?: string;
  readonly preview?: string;
  readonly reportPreview?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface DeliveryContextLike {
  readonly sourceRunId?: string;
  readonly runId?: string;
  readonly reviewBasis?: ReviewBasis;
  readonly kind?: 'live' | 'frozen' | 'unavailable';
  readonly workspaceId?: string;
  readonly scope?: readonly string[];
  readonly filesPath?: string;
  readonly diffPath?: string;
  readonly reason?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isReplyHidden(reply: ReplyPostLike): boolean {
  if (reply.hidden === true || reply.blindPending === true || reply.masked === true) {
    return true;
  }
  const p = reply.payload;
  return Boolean(p && (p['hidden'] === true || p['blindPending'] === true || p['masked'] === true));
}

export function resolveReplyBody(
  reply: ReplyPostLike,
  runsDir?: string,
): {
  readonly text: string | null;
  readonly previewOnly: boolean;
  readonly truncated: boolean;
  readonly gap?: string;
} {
  const payload = reply.payload ?? {};
  const direct =
    nonEmptyStr(reply.text) ??
    nonEmptyStr(reply.body) ??
    nonEmptyStr(payload['text']) ??
    nonEmptyStr(payload['body']);
  if (direct !== undefined) {
    const clipped = excerptHeadTailUtf8Safe(direct, MAX_REPLY_REPORT_BYTES);
    return { text: clipped.text, previewOnly: false, truncated: clipped.truncated };
  }

  const reportPath =
    nonEmptyStr(reply.reportPath) ??
    nonEmptyStr(reply.artifactPath) ??
    nonEmptyStr(payload['reportPath']) ??
    nonEmptyStr(payload['artifactPath']);

  if (reportPath !== undefined) {
    try {
      if (runsDir) {
        const realRunsRoot = realpathSafe(runsDir);
        const realReport = realpathSafe(reportPath);
        if (
          !isWithinRootWin(realReport, realRunsRoot) ||
          foldPathKey(realReport) === foldPathKey(realRunsRoot) ||
          fs.lstatSync(reportPath).isSymbolicLink()
        ) {
          return {
            text: null,
            previewOnly: false,
            truncated: false,
            gap: `答卷 #${String(reply.id ?? '?')} 归档报告越界或为符号链接，已拒绝读取。`,
          };
        }
      }
      const bounded = readHeadTailBoundedUtf8FileSync(reportPath, MAX_REPLY_REPORT_BYTES);
      return { text: bounded.text, previewOnly: false, truncated: bounded.truncated };
    } catch {
      return {
        text: null,
        previewOnly: false,
        truncated: false,
        gap: `答卷 #${String(reply.id ?? '?')} 归档报告不可读。`,
      };
    }
  }

  const preview =
    nonEmptyStr(reply.preview) ??
    nonEmptyStr(reply.reportPreview) ??
    nonEmptyStr(payload['preview']) ??
    nonEmptyStr(payload['reportPreview']);
  if (preview !== undefined) {
    return { text: preview, previewOnly: true, truncated: false };
  }
  return { text: null, previewOnly: false, truncated: false };
}

export function extractDeliveryBasis(delivery: DeliveryContextLike): {
  readonly basis: ReviewBasis | null;
  readonly sourceRunId?: string;
} {
  const payload = (delivery.payload ?? delivery) as Record<string, unknown>;
  const sourceRunId =
    nonEmptyStr(delivery.sourceRunId) ??
    nonEmptyStr(delivery.runId) ??
    nonEmptyStr(payload['sourceRunId']) ??
    nonEmptyStr(payload['runId']);

  const rawBasis = (delivery.reviewBasis ?? payload['reviewBasis']) as ReviewBasis | undefined;
  if (rawBasis && typeof rawBasis === 'object' && 'kind' in rawBasis) {
    return { basis: rawBasis, sourceRunId };
  }
  const kind = payload['kind'];
  if (kind === 'live') {
    return {
      basis: {
        kind: 'live',
        workspaceId: nonEmptyStr(payload['workspaceId']),
        scope: Array.isArray(payload['scope']) ? (payload['scope'] as string[]) : undefined,
      },
      sourceRunId,
    };
  }
  if (kind === 'unavailable') {
    return {
      basis: { kind: 'unavailable', reason: nonEmptyStr(payload['reason']) ?? 'unavailable' },
      sourceRunId,
    };
  }
  if (kind === 'frozen' && typeof payload['filesPath'] === 'string' && typeof payload['diffPath'] === 'string') {
    return {
      basis: {
        kind: 'frozen',
        filesPath: payload['filesPath'],
        diffPath: payload['diffPath'],
        hasChanges: payload['hasChanges'] === true,
        changedCount: Number(payload['changedCount'] ?? 0),
        addedCount: Number(payload['addedCount'] ?? 0),
        deletedCount: Number(payload['deletedCount'] ?? 0),
      },
      sourceRunId,
    };
  }
  return { basis: null, sourceRunId };
}
