// packages/ui/src/components/RunDetailView.tsx — Run 详情（4 语义 Tab、fileView 与着色 Diff）

import { useState } from 'react';
import type { BoardRunDetailProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import type { BoardController } from '../controller.ts';
import { extractManifestDisclosure } from '../diff-manifest.ts';
import {
  collectRunWarnings,
  formatBytes,
  formatRunStatusLabel,
  isEphemeralBoardRun,
  resolveRunExecutionSpecs,
} from '../formatters.ts';
import { buildRunSummaryContextDraft } from '../host-context.ts';
import { deriveRunDiffTabMode, deriveRunReviewBasis } from '../review-basis.ts';
import {
  deriveAgyUsageSummaryDisplay,
  deriveRunConfigDiagnosticsDisplay,
  deriveRunDeliveryAssessmentDisplay,
  deriveRunDiagnostics,
  deriveRunInteractionDisplay,
  deriveRunLivenessDisplay,
  deriveToolEventsSummary,
} from '../run-observability.ts';
import { artifactBufferKey, type BoardRunTab, type BoardViewSnapshot } from '../state-store.ts';
import { DiffViewer } from './DiffViewer.tsx';
import { LiveElapsed, copyPlainText } from './live-clock.tsx';
import {
  ReviewBasisBadgeBar,
  RunDiffEmptyPanel,
} from './ReviewBasisSection.tsx';
import { RunOverviewTab } from './RunOverviewTab.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

export interface RunDetailViewProps {
  readonly runId: string;
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

const RUN_TABS: readonly { readonly id: BoardRunTab; readonly label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'report', label: '报告' },
  { id: 'diff', label: '变更 Diff' },
  { id: 'workspace', label: '工作区' },
];

function formatEvidenceLine(rawItem: unknown): string | null {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const item = rawItem as Record<string, unknown>;
  const kind = typeof item['kind'] === 'string' ? item['kind'] : 'evidence';
  const label =
    typeof item['uri'] === 'string'
      ? item['uri']
      : typeof item['label'] === 'string'
        ? item['label']
        : typeof item['path'] === 'string'
          ? item['path']
          : '';
  return label ? `${kind}: ${label}` : kind;
}

export function RunDetailView({ runId, snapshot, controller }: RunDetailViewProps) {
  const runDetail: BoardRunDetailProjection | null = snapshot.runDetails[runId] ?? null;
  const run: BoardRunProjection | null =
    runDetail ?? snapshot.runs.find((r) => r.runId === runId) ?? null;

  const parentCaseDetail = run ? (snapshot.caseDetails[run.caseId] ?? null) : null;
  const parentCase = run
    ? (snapshot.cases.find((c) => c.caseId === run.caseId) ?? parentCaseDetail)
    : null;

  const [prevRunId, setPrevRunId] = useState<string>(runId);
  const [toolEventsOverride, setToolEventsOverride] = useState<boolean | null>(null);
  if (prevRunId !== runId) {
    setPrevRunId(runId);
    setToolEventsOverride(null);
  }

  if (!run) {
    return (
      <div className="ov-run-detail" data-detail-run-id={runId}>
        <div className="ov-detail-body">
          <div className="ov-detail-empty">
            {snapshot.detailError ? '运行详情加载失败，请关闭浮层或重试。' : '运行详情加载中…'}
            {snapshot.detailError ? (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="ov-btn"
                  onClick={() =>
                    void controller.selectRun(
                      runId,
                      snapshot.originCaseId
                        ? {
                            fromCaseId: snapshot.originCaseId,
                            fromCaseTab: snapshot.originCaseTab,
                          }
                        : undefined,
                    )
                  }
                >
                  重试加载
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const ephemeral = isEphemeralBoardRun(run);
  const specs = resolveRunExecutionSpecs(run);
  const stopEvidence =
    run.result?.['stopEvidence'] && typeof run.result['stopEvidence'] === 'object'
      ? (run.result['stopEvidence'] as Record<string, unknown>)
      : run.execution['stopEvidence'] && typeof run.execution['stopEvidence'] === 'object'
        ? (run.execution['stopEvidence'] as Record<string, unknown>)
        : null;
  const warnings = collectRunWarnings(run);
  const toolSummary = deriveToolEventsSummary(run);
  const usageDisplay = deriveAgyUsageSummaryDisplay(run);
  const diagnostics = deriveRunDiagnostics(run);
  const liveness = deriveRunLivenessDisplay(run);
  const configDiagnostics = deriveRunConfigDiagnosticsDisplay(run);
  const interaction = deriveRunInteractionDisplay(run);
  const deliveryAssessment = deriveRunDeliveryAssessmentDisplay(run);
  const activityText =
    typeof run.activityText === 'string' && run.activityText.trim().length > 0
      ? run.activityText.trim()
      : null;
  const reviewBasis = deriveRunReviewBasis(run);
  const manifestDisclosure = extractManifestDisclosure(run);
  const toolEventsExpanded = toolEventsOverride ?? !toolSummary.defaultCollapsed;
  const evidenceLines = Array.isArray(run.result?.['evidence'])
    ? (run.result!['evidence'] as readonly unknown[]).map(formatEvidenceLine).filter((x): x is string => x !== null)
    : [];

  const reportBuffer = snapshot.artifactBuffers[artifactBufferKey(run.runId, 'report')];
  const diffBuffer = snapshot.artifactBuffers[artifactBufferKey(run.runId, 'diff')];
  const reportTotalBytes = reportBuffer?.totalBytes ?? run.reportBytes;
  const diffTotalBytes = diffBuffer?.totalBytes ?? run.diffBytes;
  const reportLoadedBytes = reportBuffer ? reportBuffer.content.length : 0;
  const diffLoadedBytes = diffBuffer ? diffBuffer.content.length : 0;
  const diffBufferLoaded = Boolean(diffBuffer && !diffBuffer.loading && !diffBuffer.error);
  const runDetailVerified = runDetail !== null && !snapshot.staleRunDetailIds.includes(runId);
  const diffTabMode = deriveRunDiffTabMode({
    run,
    runDetailLoaded: runDetailVerified,
    reviewBasis,
    diffTotalBytes,
    diffBufferContent: diffBuffer?.content ?? '',
    diffBufferLoaded,
    diffBufferError: diffBuffer?.error ?? null,
    disclosure: manifestDisclosure,
  });

  const handleCopyPath = (label: string, filePath: string): void => {
    void copyPlainText(filePath).then((ok) => {
      controller.notifyStatus(ok ? `已复制${label}路径：${filePath}` : `${label}路径：${filePath}`);
    });
  };

  const handleRunContextAction = (): void => {
    const built = buildRunSummaryContextDraft({
      run,
      parentCase,
      parentCaseDetail,
    });
    if (!built.ok) {
      controller.notifyStatus(built.reason);
      return;
    }
    if (snapshot.canUpdateModelContext) {
      controller.openContextPreview(built.draft);
      return;
    }
    void copyPlainText(built.draft.text).then((ok) => {
      controller.notifyStatus(
        ok
          ? `已复制运行摘要参考：${run.runId}`
          : `运行摘要参考已就绪（${run.runId}），当前环境不支持自动写入剪贴板。`,
      );
    });
  };

  return (
    <div className="ov-run-detail" data-detail-run-id={run.runId}>
      <div className="ov-detail-head">
        <div className="ov-detail-top">
          <div className="ov-detail-title-group">
            <div className="ov-detail-title-line">
              <h3>Run · {run.runId}</h3>
              <span className="ov-badge">{formatRunStatusLabel(run.status)}</span>
              {ephemeral ? <span className="ov-badge ov-tone-neutral">临时轮</span> : null}
            </div>
            <span className="ov-subtle ov-mono">
              {run.memberId} · {run.adapter} · {run.purpose}/{run.access} · 耗时{' '}
              <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} />
            </span>
          </div>

          <div className="ov-detail-actions">
            {snapshot.canUpdateModelContext ? (
              <button
                type="button"
                className="ov-btn"
                data-action="attach-run-context"
                data-run-id={run.runId}
                onClick={handleRunContextAction}
              >
                挂载到对话上下文
              </button>
            ) : (
              <button
                type="button"
                className="ov-btn ov-btn-ghost"
                data-action="copy-run-context"
                data-run-id={run.runId}
                onClick={handleRunContextAction}
              >
                复制运行摘要
              </button>
            )}
            {!ephemeral && run.canOpenScene ? (
              <button
                type="button"
                className="ov-btn"
                data-action="detail-open-scene"
                data-run-id={run.runId}
                onClick={() => void controller.openScene({ runId: run.runId })}
              >
                打开现场
              </button>
            ) : null}
            {run.canStop ? (
              <button
                type="button"
                className="ov-btn ov-btn-danger"
                data-action="detail-stop-run"
                data-run-id={run.runId}
                onClick={() => void controller.stopRun(run.runId)}
              >
                停止运行
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="ov-tabbar" role="tablist" aria-label="运行详情视图">
        {RUN_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={snapshot.activeRunTab === tab.id}
            data-run-tab={tab.id}
            className={`ov-tab-item${snapshot.activeRunTab === tab.id ? ' is-active' : ''}`}
            onClick={() => controller.setRunTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="ov-detail-body">
          {snapshot.activeRunTab === 'overview' ? (
            <RunOverviewTab
              run={run}
              specs={specs}
              activityText={activityText}
              reviewBasis={reviewBasis}
              usageDisplay={usageDisplay}
              stopEvidence={stopEvidence}
              diagnostics={diagnostics}
              liveness={liveness}
              configDiagnostics={configDiagnostics}
              interaction={interaction}
              deliveryAssessment={deliveryAssessment}
              warnings={warnings}
              toolSummary={toolSummary}
              toolEventsExpanded={toolEventsExpanded}
              onToggleToolEvents={() => setToolEventsOverride(!toolEventsExpanded)}
              evidenceLines={evidenceLines}
              onSelectCase={(cid) => void controller.selectCase(cid)}
            />
          ) : null}

          {snapshot.activeRunTab === 'report' ? (
            <section className="ov-section" data-artifact-kind="report">
              <div className="ov-section-head">
                <h4>完整报告（已加载 {formatBytes(reportLoadedBytes)} / {formatBytes(reportTotalBytes)}）</h4>
                <div className="ov-chips">
                  {run.reportPath ? (
                    <>
                      <button type="button" className="ov-btn" data-action="open-file-report" onClick={() => void controller.openFileView(run.runId, 'report')}>
                        侧栏打开报告
                      </button>
                      <button type="button" className="ov-btn ov-btn-ghost" onClick={() => handleCopyPath('报告', run.reportPath!)}>
                        复制路径
                      </button>
                    </>
                  ) : null}
                  {run.hasReport || run.reportPreview ? (
                    <button
                      type="button"
                      className="ov-btn ov-btn-primary"
                      data-action="load-report"
                      disabled={reportBuffer?.loading}
                      onClick={() => void controller.loadArtifactSlice(run.runId, 'report', Boolean(reportBuffer && !reportBuffer.hasMore))}
                    >
                      {reportBuffer?.loading ? '加载中…' : !reportBuffer ? '加载完整报告（32 KiB）' : reportBuffer.hasMore ? '继续追加 32 KiB' : '重新加载'}
                    </button>
                  ) : null}
                </div>
              </div>
              {reportBuffer?.error ? <p className="ov-inline-error">{reportBuffer.error}</p> : null}
              {reportBuffer && reportBuffer.content.length > 0 ? (
                <SafeMarkdown source={reportBuffer.content} />
              ) : run.reportPreview ? (
                <SafeMarkdown source={run.reportPreview} />
              ) : (
                <p className="ov-muted">当前运行暂无报告内容，或尚未加载 32 KiB 切片。</p>
              )}
            </section>
          ) : null}

          {snapshot.activeRunTab === 'diff' ? (
            <section className="ov-section" data-artifact-kind="diff">
              <div className="ov-section-head">
                <h4>变更 Diff（{formatBytes(diffTotalBytes)}）</h4>
                <div className="ov-chips">
                  {run.diffPath ? (
                    <>
                      <button type="button" className="ov-btn" data-action="open-file-diff" onClick={() => void controller.openFileView(run.runId, 'diff')}>
                        侧栏打开 Diff
                      </button>
                      <button type="button" className="ov-btn ov-btn-ghost" onClick={() => handleCopyPath('Diff', run.diffPath!)}>
                        复制路径
                      </button>
                    </>
                  ) : null}
                  {(diffTabMode.mode === 'diff_viewer' ||
                    (diffTabMode.mode === 'frozen_empty_patch' &&
                      diffTabMode.emptyReason === 'patch_missing_or_empty')) &&
                  run.hasDiff ? (
                    <button
                      type="button"
                      className="ov-btn ov-btn-primary"
                      data-action="load-diff"
                      disabled={diffBuffer?.loading}
                      onClick={() => void controller.loadArtifactSlice(run.runId, 'diff', Boolean(diffBuffer && !diffBuffer.hasMore))}
                    >
                      {diffBuffer?.loading ? '加载中…' : !diffBuffer ? '加载变更 Diff（32 KiB）' : diffBuffer.hasMore ? '继续追加 32 KiB' : '重新加载'}
                    </button>
                  ) : null}
                </div>
              </div>
              {reviewBasis ? <ReviewBasisBadgeBar basis={reviewBasis} location="diff-top" /> : null}
              {diffBuffer?.error ? <p className="ov-inline-error">{diffBuffer.error}</p> : null}
              {diffTabMode.mode === 'diff_viewer' ? (
                <DiffViewer
                  run={run}
                  content={diffBuffer?.content ?? ''}
                  hasMore={diffBuffer?.hasMore ?? false}
                  sliceLoaded={diffBufferLoaded}
                  loading={diffBuffer?.loading ?? false}
                  totalBytes={diffTotalBytes}
                  loadedBytes={diffLoadedBytes}
                  onLoadMore={() => void controller.loadArtifactSlice(run.runId, 'diff', false)}
                />
              ) : (
                <RunDiffEmptyPanel
                  mode={diffTabMode}
                  reviewBasis={reviewBasis}
                  disclosure={manifestDisclosure}
                />
              )}
            </section>
          ) : null}

          {snapshot.activeRunTab === 'workspace' ? (
            <section className="ov-section">
              <div className="ov-section-head">
                <h4>工作区与隔离现场</h4>
                {!ephemeral && run.canOpenScene ? (
                  <button type="button" className="ov-btn" onClick={() => void controller.openScene({ runId: run.runId })}>
                    打开现场
                  </button>
                ) : null}
              </div>
              <dl className="ov-kv">
                <dt>隔离模式</dt>
                <dd className="ov-mono">{run.isolation ?? 'direct'}</dd>
                <dt>会话类型</dt>
                <dd>{ephemeral ? '临时轮（无持久化现场）' : run.threadId ? `持久线程 ${run.threadId}` : '标准会话'}</dd>
                {run.worktreeRetentionItem ? (
                  <>
                    <dt>Worktree 留存</dt>
                    <dd className="ov-mono">
                      {run.worktreeRetentionItem.state} ({run.worktreeRetentionItem.group})
                      {run.worktreeRetentionItem.path ? ` · ${run.worktreeRetentionItem.path}` : ''}
                    </dd>
                  </>
                ) : null}
                {runDetail?.workspace ? (
                  <>
                    <dt>工作区路径</dt>
                    <dd className="ov-mono">{runDetail.workspace.checkoutRoot}</dd>
                    <dt>基准提交</dt>
                    <dd className="ov-mono">{runDetail.workspace.baseCommit ?? '—'}</dd>
                    <dt>当前写锁</dt>
                    <dd className="ov-mono">{runDetail.workspace.writerRunId ?? '空闲'}</dd>
                  </>
                ) : null}
              </dl>
            </section>
          ) : null}
        </div>
    </div>
  );
}
