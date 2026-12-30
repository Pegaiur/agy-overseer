// packages/platform/src/frozen-changes-required.ts — 必需工件 mode="changes" 统一完整加载与真实字节计量（store 与 drivers 单源共享）

import fs from 'node:fs';
import path from 'node:path';
import {
  extractDiffSectionPaths,
  type WorktreeFilesManifest,
} from '@ovsr/protocol';
import { realpathSafe } from './layout.ts';
import { foldPathKey, isWithinRootWin } from './path-lexical.ts';

/** 必需工件单件默认硬上限（64 KiB UTF-8 字节）。 */
export const REQUIRED_CHANGES_MAX_SINGLE_BYTES = 65_536 as const;
/** files.json 清单读取上限（256 KiB，防止恶意超大 JSON 耗尽内存）。 */
const MAX_REQUIRED_MANIFEST_BYTES = 256 * 1024;
const UNSAFE_RUN_ID_CHARS = /[\\/\x00-\x1f\x7f]/;

export type RequiredChangesArchiveFailureCode =
  | 'too_large'
  | 'missing'
  | 'escape'
  | 'incomplete'
  | 'invalid'
  | 'unreadable';

export type RequiredFrozenChangesResult =
  | {
      readonly ok: true;
      readonly manifest: WorktreeFilesManifest;
      readonly sections: readonly string[];
      readonly text: string;
      readonly bytes: number;
    }
  | {
      readonly ok: false;
      readonly code: RequiredChangesArchiveFailureCode;
      readonly actualBytes: number;
      readonly message: string;
    };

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

function isSafeGitRelPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  if (/[\x00\r\n]/.test(rawPath)) return null;
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    return null;
  }
  const normalized = rawPath.replaceAll('\\', '/');
  for (const seg of normalized.split('/')) {
    if (seg === '.' || seg === '..') return null;
  }
  return normalized;
}

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** 全缓冲检查零 NUL 字节并执行严格 UTF-8 无损解码（绝不抽样跳过尾部二进制或以 U+FFFD 静默损坏）。 */
function decodeStrictUtf8Text(buf: Buffer): { readonly ok: true; readonly text: string } | { readonly ok: false } {
  if (buf.includes(0)) return { ok: false };
  try {
    return { ok: true, text: FATAL_UTF8_DECODER.decode(buf) };
  } catch {
    return { ok: false };
  }
}

function formatRequiredManifestSection(manifest: WorktreeFilesManifest): string {
  const lines = [
    '[变更清单]',
    `- changed (${manifest.changed.length}): ${manifest.changed.join(', ') || '(无)'}`,
    `- added (${manifest.added.length}): ${manifest.added.join(', ') || '(无)'}`,
    `- deleted (${manifest.deleted.length}): ${manifest.deleted.join(', ') || '(无)'}`,
  ];
  if (manifest.outOfScope.length > 0) {
    lines.push(`- outOfScope (${manifest.outOfScope.length}，仅披露路径): ${manifest.outOfScope.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * 必需工件 `mode: 'changes'` 统一完整加载与精确 UTF-8 字节计量：
 * - 受理期预检（@ovsr/store）与运行期派发（@ovsr/drivers）共享本唯一实现，口径字节级一致；
 * - 严格校验归档锚定与符号链接边界、清单结构、diff 双向覆盖、addedFiles 一一映射；
 * - 任何 `diffTruncated`、`scopeGaps`、二进制补丁/二进制新增文件、新增文件截断或缺档一律 Fail-Closed 返回 `incomplete`/`missing`；
 * - 完整加载 `[变更清单]` + 完整 `diff.patch` + 全部新增文件正文（不做 16 KiB / 4 KiB / 8 文件摘录截断），
 *   精确按 UTF-8 字节对照 `maxBytes`（默认 64 KiB），超限返回 `code: 'too_large'` 及真实字节数。
 */
export function loadRequiredFrozenChangesArchive(input: {
  readonly runsDir: string;
  readonly runId: string;
  readonly maxBytes?: number;
  readonly platform?: NodeJS.Platform;
}): RequiredFrozenChangesResult {
  const platform = input.platform ?? process.platform;
  const maxBytes =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes >= 1
      ? Math.floor(input.maxBytes)
      : REQUIRED_CHANGES_MAX_SINGLE_BYTES;

  const { runsDir, runId } = input;
  if (
    typeof runId !== 'string' ||
    runId.length === 0 ||
    runId.trim() !== runId ||
    runId === '.' ||
    runId === '..' ||
    UNSAFE_RUN_ID_CHARS.test(runId)
  ) {
    return {
      ok: false,
      code: 'invalid',
      actualBytes: 0,
      message: `非法 runId：${JSON.stringify(runId)}`,
    };
  }

  const realRunsDir = realpathSafe(runsDir);
  const expectedRunDir = path.join(realRunsDir, runId);
  if (
    !isWithinRootWin(expectedRunDir, realRunsDir) ||
    foldPathKey(expectedRunDir, platform) === foldPathKey(realRunsDir, platform)
  ) {
    return { ok: false, code: 'escape', actualBytes: 0, message: '归档目录超出 runsDir 边界。' };
  }

  try {
    const runDirLstat = fs.lstatSync(expectedRunDir);
    if (runDirLstat.isSymbolicLink()) {
      return { ok: false, code: 'escape', actualBytes: 0, message: 'runDir 不得为符号链接或 Junction。' };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, code: 'missing', actualBytes: 0, message: '缺少冻结变更归档目录。' };
    }
    return {
      ok: false,
      code: 'unreadable',
      actualBytes: 0,
      message: `无法核验归档目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const realRunDir = realpathSafe(expectedRunDir);
  if (
    !isWithinRootWin(realRunDir, realRunsDir) ||
    foldPathKey(realRunDir, platform) !== foldPathKey(expectedRunDir, platform)
  ) {
    return { ok: false, code: 'escape', actualBytes: 0, message: '归档目录逃逸出预期边界。' };
  }

  // 1. 锚定并读取校验 files.json
  const filesPath = path.join(expectedRunDir, 'files.json');
  const diffPath = path.join(expectedRunDir, 'diff.patch');
  const expectedAddedRoot = path.join(expectedRunDir, 'added');

  let filesLstat: fs.Stats;
  try {
    filesLstat = fs.lstatSync(filesPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, code: 'missing', actualBytes: 0, message: '缺少冻结变更清单 files.json。' };
    }
    return {
      ok: false,
      code: 'unreadable',
      actualBytes: 0,
      message: `无法读取 files.json：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (
    filesLstat.isSymbolicLink() ||
    foldPathKey(realpathSafe(filesPath), platform) !== foldPathKey(filesPath, platform)
  ) {
    return { ok: false, code: 'escape', actualBytes: 0, message: 'files.json 为符号链接或越界逃逸。' };
  }
  const filesStat = fs.statSync(realpathSafe(filesPath));
  if (!filesStat.isFile()) {
    return { ok: false, code: 'invalid', actualBytes: 0, message: 'files.json 不是普通文件。' };
  }
  if (filesStat.size > MAX_REQUIRED_MANIFEST_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      actualBytes: filesStat.size,
      message: `files.json 大小 ${filesStat.size} 字节超过安全上限。`,
    };
  }

  let manifest: WorktreeFilesManifest;
  try {
    const parsed = JSON.parse(fs.readFileSync(realpathSafe(filesPath), 'utf8')) as Partial<WorktreeFilesManifest>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !isStringArray(parsed.changed) ||
      !isStringArray(parsed.added) ||
      !isStringArray(parsed.deleted) ||
      !isStringArray(parsed.outOfScope) ||
      !Array.isArray(parsed.addedFiles) ||
      (parsed.diffTruncated !== undefined && typeof parsed.diffTruncated !== 'boolean') ||
      (parsed.scopeGaps !== undefined &&
        (!Array.isArray(parsed.scopeGaps) || !parsed.scopeGaps.every(isValidScopeGapItem)))
    ) {
      return { ok: false, code: 'invalid', actualBytes: 0, message: 'files.json 结构不合法。' };
    }
    manifest = parsed as WorktreeFilesManifest;
  } catch {
    return { ok: false, code: 'invalid', actualBytes: 0, message: 'files.json JSON 解析失败。' };
  }

  // 2. 锚定校验 diff.patch 与 added 目录
  let diffLstat: fs.Stats;
  try {
    diffLstat = fs.lstatSync(diffPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: false, code: 'missing', actualBytes: 0, message: '缺少冻结变更补丁 diff.patch。' };
    }
    return {
      ok: false,
      code: 'unreadable',
      actualBytes: 0,
      message: `无法读取 diff.patch：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (
    diffLstat.isSymbolicLink() ||
    foldPathKey(realpathSafe(diffPath), platform) !== foldPathKey(diffPath, platform)
  ) {
    return { ok: false, code: 'escape', actualBytes: 0, message: 'diff.patch 为符号链接或越界逃逸。' };
  }
  const realDiffPath = realpathSafe(diffPath);
  const diffStat = fs.statSync(realDiffPath);
  if (!diffStat.isFile()) {
    return { ok: false, code: 'invalid', actualBytes: 0, message: 'diff.patch 不是普通文件。' };
  }

  try {
    const addedLstat = fs.lstatSync(expectedAddedRoot);
    if (
      addedLstat.isSymbolicLink() ||
      foldPathKey(realpathSafe(expectedAddedRoot), platform) !== foldPathKey(expectedAddedRoot, platform)
    ) {
      return { ok: false, code: 'escape', actualBytes: 0, message: 'added 目录为符号链接或越界逃逸。' };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, code: 'escape', actualBytes: 0, message: '无法核验 added 目录安全性。' };
    }
  }

  // 3. 完整交付硬门禁：严禁 diffTruncated、scopeGaps 或被截断的新增文件进入必需工件通道
  if (manifest.diffTruncated === true) {
    return {
      ok: false,
      code: 'incomplete',
      actualBytes: diffStat.size,
      message: '冻结归档 diff.patch 已被截断，禁止冒充完整必需工件交付。',
    };
  }
  if (manifest.scopeGaps && manifest.scopeGaps.length > 0) {
    return {
      ok: false,
      code: 'incomplete',
      actualBytes: 0,
      message: `冻结归档存在 ${manifest.scopeGaps.length} 项跨 scope 重命名/复制缺口，禁止作为完整必需工件交付。`,
    };
  }

  // 4. 校验 added 与 addedFiles 一一映射、物理锚定与完整未截断
  const addedSet = new Set(manifest.added);
  const addedFileMap = new Map<string, (typeof manifest.addedFiles)[number]>();
  const addedStats = new Map<string, { readonly realPath: string; readonly size: number }>();

  for (const entry of manifest.addedFiles) {
    if (
      typeof entry.path !== 'string' ||
      typeof entry.frozenPath !== 'string' ||
      typeof entry.bytes !== 'number' ||
      entry.bytes < 0 ||
      addedFileMap.has(entry.path) ||
      !addedSet.has(entry.path)
    ) {
      return { ok: false, code: 'invalid', actualBytes: 0, message: 'addedFiles 元数据非法或与 added 不匹配。' };
    }
    const safeRel = isSafeGitRelPath(entry.path);
    if (!safeRel) {
      return { ok: false, code: 'invalid', actualBytes: 0, message: `addedFiles 路径非法：${entry.path}` };
    }
    const expectedFrozen = path.join(expectedAddedRoot, ...safeRel.split('/'));
    let entryLstat: fs.Stats;
    try {
      entryLstat = fs.lstatSync(expectedFrozen);
    } catch {
      return { ok: false, code: 'missing', actualBytes: 0, message: `冻结新增文件缺失：${entry.path}` };
    }
    if (entryLstat.isSymbolicLink()) {
      return { ok: false, code: 'escape', actualBytes: 0, message: `冻结新增文件为符号链接：${entry.path}` };
    }
    const realFrozen = realpathSafe(entry.frozenPath);
    if (
      !isWithinRootWin(realFrozen, expectedAddedRoot) ||
      foldPathKey(realFrozen, platform) !== foldPathKey(expectedFrozen, platform)
    ) {
      return { ok: false, code: 'escape', actualBytes: 0, message: `冻结新增文件路径越界：${entry.path}` };
    }
    const st = fs.statSync(realFrozen);
    if (!st.isFile()) {
      return { ok: false, code: 'invalid', actualBytes: 0, message: `冻结新增条目非普通文件：${entry.path}` };
    }
    if (entry.truncated === true) {
      return {
        ok: false,
        code: 'incomplete',
        actualBytes: entry.bytes,
        message: `冻结新增文件 ${entry.path} 已被截断，禁止作为完整必需工件交付。`,
      };
    }
    if (st.size !== entry.bytes) {
      return {
        ok: false,
        code: 'invalid',
        actualBytes: st.size,
        message: `冻结新增文件长度不一致：${entry.path}（manifest=${entry.bytes}, actual=${st.size}）`,
      };
    }
    addedFileMap.set(entry.path, entry);
    addedStats.set(entry.path, { realPath: realFrozen, size: st.size });
  }

  for (const relPath of addedSet) {
    if (!addedFileMap.has(relPath)) {
      return {
        ok: false,
        code: 'missing',
        actualBytes: 0,
        message: `files.json 声明新增文件 ${relPath}，但 addedFiles 缺少对应归档。`,
      };
    }
  }

  // 5. 读正文前先按 stat.size 快速拦截超大补丁或新增文件总和，避免将 MB 级文件读入内存
  const manifestSection = formatRequiredManifestSection(manifest);
  const manifestSectionBytes = Buffer.byteLength(manifestSection, 'utf8');
  let rawAddedTotalBytes = 0;
  for (const relPath of manifest.added) {
    rawAddedTotalBytes += addedStats.get(relPath)!.size;
  }
  const lowerBoundBytes = manifestSectionBytes + diffStat.size + rawAddedTotalBytes;
  if (lowerBoundBytes > maxBytes) {
    return {
      ok: false,
      code: 'too_large',
      actualBytes: lowerBoundBytes,
      message: `冻结变更归档大小至少 ${lowerBoundBytes} UTF-8 字节（diff=${diffStat.size} B, added=${rawAddedTotalBytes} B），超过单件上限 ${maxBytes} 字节。`,
    };
  }

  // 6. 读取完整 diff.patch 并校验双向一致性与禁止二进制省略
  let diffText: string;
  try {
    const diffBuf = fs.readFileSync(realDiffPath);
    const decodedDiff = decodeStrictUtf8Text(diffBuf);
    if (!decodedDiff.ok) {
      return {
        ok: false,
        code: 'incomplete',
        actualBytes: diffBuf.byteLength,
        message: 'diff.patch 包含二进制字节或非法 UTF-8 序列，禁止作为完整文本必需工件交付。',
      };
    }
    diffText = decodedDiff.text;
  } catch (err) {
    return {
      ok: false,
      code: 'unreadable',
      actualBytes: 0,
      message: `无法读取 diff.patch：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const hasTrackedDelta = manifest.changed.length > 0 || manifest.deleted.length > 0;
  const isZeroManifest =
    manifest.changed.length === 0 &&
    manifest.added.length === 0 &&
    manifest.deleted.length === 0;
  if (hasTrackedDelta && diffText.trim().length === 0) {
    return { ok: false, code: 'invalid', actualBytes: 0, message: 'files.json 声明变更但 diff.patch 为空。' };
  }
  if (isZeroManifest && diffText.trim().length > 0) {
    return { ok: false, code: 'invalid', actualBytes: 0, message: 'files.json 为空变更但 diff.patch 非空。' };
  }

  if (diffText.trim().length > 0) {
    if (/^Binary files .+ differ$/m.test(diffText) || /^GIT binary patch$/m.test(diffText)) {
      return {
        ok: false,
        code: 'incomplete',
        actualBytes: Buffer.byteLength(diffText, 'utf8'),
        message: 'diff.patch 含二进制文件省略内容，禁止冒充完整必需工件交付。',
      };
    }
    const diffPairs = extractDiffSectionPaths(diffText);
    if (diffPairs.length === 0) {
      return { ok: false, code: 'invalid', actualBytes: 0, message: 'diff.patch 无法解析合法 diff --git 段。' };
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
            code: 'invalid',
            actualBytes: 0,
            message: `diff.patch 包含清单范围外路径：${p}`,
          };
        }
        coveredPaths.add(p);
      }
    }
    for (const expectedPath of [...manifest.changed, ...manifest.deleted]) {
      if (!coveredPaths.has(expectedPath)) {
        return {
          ok: false,
          code: 'invalid',
          actualBytes: 0,
          message: `diff.patch 缺少声明的变更文件段：${expectedPath}`,
        };
      }
    }
  }

  // 7. 完整装配 [变更清单] + 完整 [变更补丁] + 全部 [新增文件] 正文（零摘录截断）
  const sections: string[] = [manifestSection];
  if (diffText.trim().length > 0) {
    sections.push(`[变更补丁]\n\`\`\`diff\n${diffText}\n\`\`\``);
  }

  if (manifest.added.length > 0) {
    const addedBlocks: string[] = [];
    for (const relPath of manifest.added) {
      const info = addedStats.get(relPath)!;
      let rawBuf: Buffer;
      try {
        rawBuf = fs.readFileSync(info.realPath);
      } catch (err) {
        return {
          ok: false,
          code: 'unreadable',
          actualBytes: 0,
          message: `无法读取冻结新增文件 ${relPath}：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const decodedAdded = decodeStrictUtf8Text(rawBuf);
      if (!decodedAdded.ok) {
        return {
          ok: false,
          code: 'incomplete',
          actualBytes: rawBuf.byteLength,
          message: `冻结新增文件 ${relPath} 包含二进制字节或非法 UTF-8 序列，禁止冒充完整文本必需工件交付。`,
        };
      }
      addedBlocks.push(`### ${relPath}\n\`\`\`\n${decodedAdded.text}\n\`\`\``);
    }
    sections.push(['[新增文件]', ...addedBlocks].join('\n\n'));
  }

  const text = sections.join('\n\n').trim();
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) {
    return {
      ok: false,
      code: 'too_large',
      actualBytes: bytes,
      message: `冻结变更归档完整内容大小 ${bytes} UTF-8 字节，超过单件上限 ${maxBytes} 字节。`,
    };
  }

  return {
    ok: true,
    manifest,
    sections,
    text,
    bytes,
  };
}
