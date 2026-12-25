// packages/ui/src/diff-manifest.ts — Run result.manifest 真实协议对象解析与新增文件/越界/裁剪缺口披露

import type { BoardRunProjection } from '@ovsr/protocol/ui';
import { formatBytes } from './formatters.ts';

export interface ParsedAddedFileItem {
  readonly path: string;
  readonly bytes: number | null;
  readonly truncated: boolean;
}

export interface ParsedScopeGapItem {
  readonly key: string;
  readonly label: string;
}

export interface ManifestDisclosure {
  readonly changedFiles: number | null;
  readonly addedFilesCount: number | null;
  readonly deletedFilesCount: number | null;
  readonly diffTruncated: boolean;
  readonly addedFilesList: readonly ParsedAddedFileItem[];
  readonly outOfScope: readonly string[];
  readonly scopeGaps: readonly ParsedScopeGapItem[];
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function readNum(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/** 按 WorktreeAddedFileEntry 真实协议对象结构解析 addedFiles（兼容旧字符串数组兜底）。 */
export function parseAddedFileEntries(raw: unknown): ParsedAddedFileItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedAddedFileItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push({ path: item.trim(), bytes: null, truncated: false });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const filePath = typeof obj['path'] === 'string' ? obj['path'].trim() : '';
    if (!filePath) continue;
    out.push({
      path: filePath,
      bytes: readNum(obj['bytes']),
      truncated: obj['truncated'] === true,
    });
  }
  return out;
}

/** 按 WorktreeScopeGap 真实协议对象结构解析跨范围 rename/copy 裁剪缺口（兼容字符串兜底）。 */
export function parseScopeGapEntries(raw: unknown): ParsedScopeGapItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedScopeGapItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      const s = item.trim();
      out.push({ key: s, label: s });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const kind = typeof obj['kind'] === 'string' ? obj['kind'].trim() : 'change';
    const oldPath = typeof obj['oldPath'] === 'string' ? obj['oldPath'].trim() : '';
    const newPath = typeof obj['newPath'] === 'string' ? obj['newPath'].trim() : '';
    const direction =
      obj['direction'] === 'out_to_in'
        ? '范围外→范围内'
        : obj['direction'] === 'in_to_out'
          ? '范围内→范围外'
          : typeof obj['direction'] === 'string'
            ? obj['direction']
            : '';
    const reason = typeof obj['reason'] === 'string' ? obj['reason'].trim() : '';
    if (!oldPath && !newPath && !reason) continue;
    const pathPart = oldPath && newPath ? `${oldPath} → ${newPath}` : newPath || oldPath;
    const tagPart = direction ? `${kind} · ${direction}` : kind;
    const label = `[${tagPart}] ${pathPart}${reason ? `（${reason}）` : ''}`;
    out.push({ key: `${kind}:${oldPath}->${newPath}:${reason}`, label });
  }
  return out;
}

export function extractManifestDisclosure(run: BoardRunProjection): ManifestDisclosure {
  const result = run.result;
  const manifest =
    result?.['manifest'] && typeof result['manifest'] === 'object' && !Array.isArray(result['manifest'])
      ? (result['manifest'] as Record<string, unknown>)
      : null;

  const addedByPath = new Map<string, ParsedAddedFileItem>();
  for (const entry of [
    ...parseAddedFileEntries(manifest?.['addedFiles']),
    ...parseAddedFileEntries(result?.['addedFiles']),
  ]) {
    if (!addedByPath.has(entry.path)) {
      addedByPath.set(entry.path, entry);
    }
  }
  const addedFilesList = [...addedByPath.values()];

  const outOfScope = [
    ...new Set([
      ...readStringArray(manifest?.['outOfScope']),
      ...readStringArray(result?.['outOfScope']),
    ]),
  ];

  const gapByKey = new Map<string, ParsedScopeGapItem>();
  for (const gap of [
    ...parseScopeGapEntries(manifest?.['scopeGaps']),
    ...parseScopeGapEntries(result?.['scopeGaps']),
  ]) {
    if (!gapByKey.has(gap.key)) {
      gapByKey.set(gap.key, gap);
    }
  }
  const scopeGaps = [...gapByKey.values()];

  const changedFiles =
    readNum(run.changedCount) ??
    readNum(manifest?.['changedCount']) ??
    (Array.isArray(manifest?.['changed']) ? manifest['changed'].length : null);
  const addedFilesCount =
    readNum(run.addedCount) ??
    readNum(manifest?.['addedCount']) ??
    (Array.isArray(manifest?.['added']) ? manifest['added'].length : null) ??
    (addedFilesList.length > 0 ? addedFilesList.length : null);
  const deletedFilesCount =
    readNum(run.deletedCount) ??
    readNum(manifest?.['deletedCount']) ??
    (Array.isArray(manifest?.['deleted']) ? manifest['deleted'].length : null);

  const diffTruncated =
    result?.['diffTruncated'] === true || manifest?.['diffTruncated'] === true;

  return {
    changedFiles,
    addedFilesCount,
    deletedFilesCount,
    diffTruncated,
    addedFilesList,
    outOfScope,
    scopeGaps,
  };
}

export function formatAddedFileEntry(item: ParsedAddedFileItem): string {
  const meta: string[] = [];
  if (item.bytes !== null) meta.push(formatBytes(item.bytes));
  if (item.truncated) meta.push('已截断');
  return meta.length > 0 ? `${item.path} (${meta.join(' · ')})` : item.path;
}
