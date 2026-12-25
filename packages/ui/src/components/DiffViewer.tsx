// packages/ui/src/components/DiffViewer.tsx — 分文件可折叠着色 Diff 查看器（基于 @ovsr/protocol/ui#parseUnifiedDiff）

import { useMemo, useRef, useState } from 'react';
import {
  parseUnifiedDiff,
  type BoardRunProjection,
  type UnifiedDiffFile,
  type UnifiedDiffFileStatus,
} from '@ovsr/protocol/ui';
import { formatBytes } from '../formatters.ts';
import { extractManifestDisclosure, formatAddedFileEntry } from '../diff-manifest.ts';

export interface DiffViewerProps {
  readonly run: BoardRunProjection;
  readonly content: string;
  readonly hasMore: boolean;
  readonly sliceLoaded?: boolean;
  readonly loading: boolean;
  readonly totalBytes: number | null;
  readonly loadedBytes: number;
  readonly onLoadMore: () => void;
}

function statusShortTag(status: UnifiedDiffFileStatus): { readonly label: string; readonly tone: string } {
  switch (status) {
    case 'added':
      return { label: 'A', tone: 'ov-tone-green' };
    case 'deleted':
      return { label: 'D', tone: 'ov-tone-red' };
    case 'renamed':
      return { label: 'R', tone: 'ov-tone-amber' };
    case 'copied':
      return { label: 'C', tone: 'ov-tone-info' };
    default:
      return { label: 'M', tone: 'ov-tone-info' };
  }
}

function DiffFileCard({
  file,
  collapsed,
  onToggle,
  cardRef,
}: {
  readonly file: UnifiedDiffFile;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly cardRef?: (node: HTMLDivElement | null) => void;
}) {
  const tag = statusShortTag(file.status);
  const pathTitle =
    file.status === 'renamed' || file.status === 'copied'
      ? `${file.oldPath} → ${file.newPath}`
      : file.displayPath || '(未命名路径)';

  return (
    <div
      ref={cardRef}
      className="ov-diff-file"
      data-diff-file={file.displayPath}
      data-diff-status={file.status}
    >
      <button
        type="button"
        className="ov-diff-file-head"
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <div className="ov-chips">
          <span className="ov-diff-caret" aria-hidden="true">
            {collapsed ? '▸' : '▾'}
          </span>
          <span className={`ov-badge ${tag.tone}`}>{tag.label}</span>
          <span className="ov-mono ov-diff-path">{pathTitle}</span>
          {file.isBinary ? <span className="ov-badge ov-tone-amber">二进制文件</span> : null}
          {file.incompleteTail ? <span className="ov-badge ov-tone-amber">切片未闭合</span> : null}
        </div>
        <div className="ov-chips">
          {file.additions > 0 ? (
            <span className="ov-chip ov-diff-stat-add">+{file.additions}</span>
          ) : null}
          {file.deletions > 0 ? (
            <span className="ov-chip ov-diff-stat-del">-{file.deletions}</span>
          ) : null}
        </div>
      </button>

      {!collapsed ? (
        <div className="ov-diff-code">
          {file.isBinary ? (
            <div className="ov-diff-binary-note">
              二进制文件变更，已略过逐行内容展示。
            </div>
          ) : file.hunks.length === 0 ? (
            <div className="ov-diff-binary-note">
              {file.metaLines.length > 0 ? file.metaLines.join(' · ') : '无文本行差异（仅元信息/模式变更）。'}
            </div>
          ) : (
            file.hunks.map((hunk, hIdx) => (
              <div key={`h-${hIdx}`} className="ov-diff-hunk">
                <div className="ov-diff-line is-hunk">
                  <span>{hunk.header}</span>
                </div>
                {hunk.lines.map((line, lIdx) => {
                  const rowCls =
                    line.kind === 'add'
                      ? 'ov-diff-line is-add'
                      : line.kind === 'del'
                        ? 'ov-diff-line is-del'
                        : line.kind === 'meta'
                          ? 'ov-diff-line is-meta'
                          : 'ov-diff-line';
                  const sign =
                    line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'meta' ? '\\' : ' ';
                  return (
                    <div key={`l-${hIdx}-${lIdx}`} className={rowCls}>
                      <span className="ov-diff-ln">{line.oldLineNumber ?? ''}</span>
                      <span className="ov-diff-ln">{line.newLineNumber ?? ''}</span>
                      <span className="ov-diff-sign">{sign}</span>
                      <span className="ov-diff-text">{line.text}</span>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

export function DiffViewer({
  run,
  content,
  hasMore,
  sliceLoaded = false,
  loading,
  totalBytes,
  loadedBytes,
  onLoadMore,
}: DiffViewerProps) {
  const [collapsedSet, setCollapsedSet] = useState<ReadonlySet<string>>(() => new Set());
  const fileNodeMapRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const parsed = useMemo(
    () => parseUnifiedDiff(content, { hasMore }),
    [content, hasMore],
  );
  const disclosure = useMemo(() => extractManifestDisclosure(run), [run]);

  const parsedPaths = useMemo(
    () => new Set(parsed.files.flatMap((f) => [f.displayPath, f.newPath, f.oldPath].filter(Boolean))),
    [parsed.files],
  );
  const missingAddedEntries = useMemo(
    () => disclosure.addedFilesList.filter((item) => !parsedPaths.has(item.path)),
    [disclosure.addedFilesList, parsedPaths],
  );
  const slicesFullyLoaded = !hasMore && (sliceLoaded || content.length > 0 || !run.hasDiff);
  const parseComplete =
    !parsed.truncated &&
    parsed.omittedFileCount === 0 &&
    parsed.omittedLineCount === 0 &&
    !disclosure.diffTruncated;
  const binaryFiles = useMemo(
    () => parsed.files.filter((f) => f.isBinary),
    [parsed.files],
  );

  const toggleFile = (fileKey: string): void => {
    setCollapsedSet((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  };

  const jumpToFile = (fileKey: string): void => {
    setCollapsedSet((prev) => {
      if (!prev.has(fileKey)) return prev;
      const next = new Set(prev);
      next.delete(fileKey);
      return next;
    });
    const node = fileNodeMapRef.current.get(fileKey);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const showSourceTruncated =
    disclosure.diffTruncated ||
    parsed.truncatedReason === 'source_marker' ||
    parsed.truncatedReason === 'max_files' ||
    parsed.truncatedReason === 'max_lines';

  return (
    <div className="ov-diff-viewer" data-diff-viewer="true">
      {/* 汇总头：明确区分 manifest 文件数与当前已解析代码行数 */}
      <div className="ov-diff-summary-bar">
        <div className="ov-chips">
          <span className="ov-chip" data-manifest-counts="true">
            manifest 文件数：变更 {disclosure.changedFiles ?? parsed.files.length} 文件 / 新增{' '}
            {disclosure.addedFilesCount ?? 0} 文件 / 删除 {disclosure.deletedFilesCount ?? 0} 文件
          </span>
          <span className="ov-chip">
            已解析 {parsed.files.length} 文件 · +{parsed.totalAdditions} / -{parsed.totalDeletions} 行
          </span>
          {totalBytes !== null && totalBytes > 0 ? (
            <span className="ov-chip">
              切片 {formatBytes(loadedBytes)} / {formatBytes(totalBytes)}
            </span>
          ) : null}
        </div>
      </div>

      {/* 披露 1：尚有未加载 32 KiB 切片 */}
      {hasMore ? (
        <div className="ov-banner ov-banner-info" data-diff-disclosure="has-more">
          <span>
            尚有未加载的 Diff 切片（当前已加载 {formatBytes(loadedBytes)} /{' '}
            {formatBytes(totalBytes)}），末尾文件/代码段可能尚未闭合。
          </span>
          <button
            type="button"
            className="ov-btn ov-btn-primary"
            disabled={loading}
            onClick={onLoadMore}
          >
            {loading ? '追加中…' : '继续追加 32 KiB'}
          </button>
        </div>
      ) : null}

      {/* 披露 2：源补丁截断或解析上限截断 */}
      {showSourceTruncated ? (
        <div className="ov-banner ov-banner-warn" data-diff-disclosure="source-truncated">
          <span>
            源补丁已截断（
            {disclosure.diffTruncated || parsed.truncatedReason === 'source_marker'
              ? 'diffTruncated / 后端补丁大小截断'
              : parsed.truncatedReason === 'max_files'
                ? `超出单次文件渲染上限，省略 ${parsed.omittedFileCount} 个文件`
                : `超出单次行数渲染上限，省略 ${parsed.omittedLineCount} 行`}
            ），请通过侧栏打开完整文件或工作区现场核查余下改动。
          </span>
        </div>
      ) : null}

      {/* 披露 3：区分「切片未加载完」「补丁截断/超出解析上限」与「确定未入 diff.patch 的未追踪新增文件」 */}
      {missingAddedEntries.length > 0 ? (
        !slicesFullyLoaded ? (
          <div className="ov-banner ov-banner-info" data-diff-disclosure="added-pending-slices">
            <div>
              <strong>
                新增文件清单（{hasMore ? '尚有未加载切片，以下文件暂未出现在已加载片段中' : '尚未加载 Diff 切片'}，共{' '}
                {missingAddedEntries.length} 个）：
              </strong>
              <span className="ov-mono"> {missingAddedEntries.map(formatAddedFileEntry).join(', ')}</span>
            </div>
          </div>
        ) : !parseComplete ? (
          <div className="ov-banner ov-banner-info" data-diff-disclosure="added-parse-truncated">
            <div>
              <strong>
                新增文件清单（补丁已截断或超出单次解析上限，以下文件未在已解析片段中出现，共{' '}
                {missingAddedEntries.length} 个）：
              </strong>
              <span className="ov-mono"> {missingAddedEntries.map(formatAddedFileEntry).join(', ')}</span>
            </div>
          </div>
        ) : (
          <div className="ov-banner ov-banner-info" data-diff-disclosure="untracked-added">
            <div>
              <strong>未进入 diff.patch 的未追踪新增文件（共 {missingAddedEntries.length} 个）：</strong>
              <span className="ov-mono"> {missingAddedEntries.map(formatAddedFileEntry).join(', ')}</span>
            </div>
          </div>
        )
      ) : null}

      {/* 披露 4：二进制文件、越界路径（outOfScope）与范围缺口（scopeGaps） */}
      {disclosure.outOfScope.length > 0 ? (
        <div className="ov-banner ov-banner-warn" data-diff-disclosure="out-of-scope">
          <span>
            ⚠ 越界变更路径（outOfScope，共 {disclosure.outOfScope.length} 项）：
            <span className="ov-mono">{disclosure.outOfScope.join(', ')}</span>
          </span>
        </div>
      ) : null}

      {disclosure.scopeGaps.length > 0 ? (
        <div className="ov-banner ov-banner-warn" data-diff-disclosure="scope-gaps">
          <span>
            ⚠ 跨范围裁剪缺口（scopeGaps，共 {disclosure.scopeGaps.length} 项）：
            {disclosure.scopeGaps.map((g) => g.label).join('；')}
          </span>
        </div>
      ) : null}

      {binaryFiles.length > 0 ? (
        <div className="ov-banner ov-banner-info" data-diff-disclosure="binary-files">
          <span>
            含 {binaryFiles.length} 个二进制文件变更（
            <span className="ov-mono">{binaryFiles.map((f) => f.displayPath).join(', ')}</span>）
          </span>
        </div>
      ) : null}

      {/* 文件索引与可折叠着色卡片 */}
      {parsed.files.length === 0 ? (
        content.trim().length > 0 ? (
          <pre className="ov-diff-pre">{content}</pre>
        ) : slicesFullyLoaded ? (
          <p className="ov-muted" data-diff-empty="loaded-empty">
            Diff 补丁正文为空；如上方存在未追踪新增文件，请核查新增文件清单或打开工作区现场。
          </p>
        ) : (
          <p className="ov-muted">尚未加载 Diff 切片内容，点击上方按钮按 32 KiB 增量加载。</p>
        )
      ) : (
        <>
          <div className="ov-diff-index">
            {parsed.files.map((file, idx) => {
              const tag = statusShortTag(file.status);
              const fileKey = `${idx}:${file.displayPath}`;
              return (
                <button
                  key={fileKey}
                  type="button"
                  className="ov-chip ov-diff-index-btn"
                  data-diff-index-target={file.displayPath}
                  title={`跳转到 ${file.displayPath}`}
                  onClick={() => jumpToFile(fileKey)}
                >
                  [{tag.label}] {file.displayPath} (+{file.additions}/-{file.deletions})
                </button>
              );
            })}
          </div>
          <div className="ov-diff-file-list">
            {parsed.files.map((file, idx) => {
              const fileKey = `${idx}:${file.displayPath}`;
              return (
                <DiffFileCard
                  key={fileKey}
                  file={file}
                  collapsed={collapsedSet.has(fileKey)}
                  onToggle={() => toggleFile(fileKey)}
                  cardRef={(node) => {
                    if (node) fileNodeMapRef.current.set(fileKey, node);
                    else fileNodeMapRef.current.delete(fileKey);
                  }}
                />
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
