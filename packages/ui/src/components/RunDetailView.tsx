// packages/ui/src/components/RunDetailView.tsx — Run 详情（窄栏防失明返回条、盲审全出口遮罩、4 语义 Tab、fileView 与 Diff）

import { useMemo, useState } from 'react';
import type { BoardRunDetailProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import { BLIND_MASK_NOTICE, isRunBlindHiddenWithDetail } from '../blind-visibility.ts';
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
  deriveRunDiagnostics,
  deriveToolEventsSummary,
  type ToolEventStatusBucket,
} from '../run-observability.ts';
import { artifactBufferKey, type BoardRunTab, type BoardViewSnapshot } from '../state-store.ts';
import { DiffViewer } from './DiffViewer.tsx';
import { LiveElapsed, NarrowDrillBar, copyPlainText } from './live-clock.tsx';
import {
  ReviewBasisBadgeBar,
  ReviewBasisSection,
  RunDiffEmptyPanel,
} from './ReviewBasisSection.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

export interface RunDetailViewProps {
  readonly runId: string;
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

const STOP_EVIDENCE_KEYS = ['protocolStop', 'forced', 'killExit', 'exitSeen', 'closeSeen', 'residualRisk'] as const;
const RUN_TABS: readonly { readonly id: BoardRunTab; readonly label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'report', label: '报告' },
  { id: 'diff', label: '变更 Diff' },
  { id: 'workspace', label: '工作区' },
];

function toolStatusBadgeTone(bucket: ToolEventStatusBucket): string {
  switch (bucket) {
    case 'completed':
      return 'ov-tone-green';
    case 'running':
      return 'ov-tone-info';
    case 'failed':
      return 'ov-tone-red';
    default:
      return 'ov-tone-neutral';
  }
}

function toolStatusBucketLabel(bucket: ToolEventStatusBucket): string {
  switch (bucket) {
    case 'completed':
      return '完成';
    case 'running':
      return '进行中';
    case 'failed':
      return '失败';
    default:
      return '已记录';
  }
}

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

  const blindHidden = useMemo(() => {
    if (!run) return false;
    return isRunBlindHiddenWithDetail(run, parentCase, parentCaseDetail);
  }, [run, parentCase, parentCaseDetail]);

  const [prevRunId, setPrevRunId] = useState<string>(runId);
  const [toolEventsOverride, setToolEventsOverride] = useState<boolean | null>(null);
  if (prevRunId !== runId) {
    setPrevRunId(runId);
    setToolEventsOverride(null);
  }

  const drillBar = (
    <NarrowDrillBar
      kind="run"
      backLabel={snapshot.originCaseId ? '← 返回所属协作' : '← 返回列表'}
      crumb={snapshot.originCaseId ? `${snapshot.originCaseId} › ${runId}` : runId}
      snapshot={snapshot}
      onBack={() => controller.goBackNarrow()}
    />
  );

  if (!run) {
    return (
      <div className="ov-run-detail" data-detail-run-id={runId}>
        {drillBar}
        <div className="ov-detail-body">
          <div className="ov-detail-empty">
            {snapshot.detailError ? '运行详情加载失败，请返回列表或重试。' : '运行详情加载中…'}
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
  const warnings = blindHidden ? [] : collectRunWarnings(run);
  const toolSummary = deriveToolEventsSummary(run, blindHidden);
  const usageDisplay = deriveAgyUsageSummaryDisplay(run, blindHidden);
  const diagnostics = deriveRunDiagnostics(run, blindHidden);
  const activityText =
    !blindHidden && typeof run.activityText === 'string' && run.activityText.trim().length > 0
      ? run.activityText.trim()
      : null;
  const reviewBasis = deriveRunReviewBasis(run, blindHidden);
  const manifestDisclosure = blindHidden ? null : extractManifestDisclosure(run);
  const toolEventsExpanded = toolEventsOverride ?? !toolSummary.defaultCollapsed;
  const evidenceLines = !blindHidden && Array.isArray(run.result?.['evidence'])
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
  const diffTabMode = blindHidden
    ? null
    : deriveRunDiffTabMode({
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
    <div className="ov-run-detail" data-detail-run-id={run.runId} data-blind-hidden={String(blindHidden)}>
      {drillBar}

      <div className="ov-detail-sticky">
        <div className="ov-detail-top">
          <div className="ov-detail-title-group">
            <div className="ov-detail-title-line">
              <h3>Run · {run.runId}</h3>
              <span className="ov-badge">{formatRunStatusLabel(run.status)}</span>
              {ephemeral ? <span className="ov-badge ov-tone-neutral">临时轮</span> : null}
              {blindHidden ? <span className="ov-badge ov-badge-blind">🔒 盲审屏蔽</span> : null}
            </div>
            <span className="ov-subtle ov-mono">
              {run.memberId} · {run.adapter} · {run.purpose}/{run.access} · 耗时{' '}
              <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} />
            </span>
          </div>

          <div className="ov-detail-actions">
            {!blindHidden ? (
              snapshot.canUpdateModelContext ? (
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
              )
            ) : null}
            {!blindHidden && !ephemeral && run.canOpenScene ? (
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

        {!blindHidden ? (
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
        ) : null}
      </div>

      {/* 盲审隐藏 Run 全出口严格短路：零正文/报告/Diff/fileView/open_scene/warnings/toolEvents/evidence */}
      {blindHidden ? (
        <div className="ov-detail-body">
          <section className="ov-section">
            <dl className="ov-kv">
              <dt>成员 / 驱动</dt>
              <dd>{run.memberId} / {run.adapter}</dd>
              <dt>状态</dt>
              <dd>{formatRunStatusLabel(run.status)}{run.reason ? ` (${run.reason})` : ''}</dd>
              <dt>所属协作</dt>
              <dd className="ov-mono">{run.caseId} (segment {run.segment})</dd>
              <dt>耗时</dt>
              <dd><LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} /></dd>
              <dt>投递阶段</dt>
              <dd>{run.sendState}</dd>
            </dl>
          </section>
          <section className="ov-blind-shield" data-blind-masked="true">
            🔒 {BLIND_MASK_NOTICE}（正文、报告、Diff、文件路径、现场入口、告警与工具轨迹均已屏蔽）
          </section>
        </div>
      ) : (
        <div className="ov-detail-body">
          {snapshot.activeRunTab === 'overview' ? (
            <>
              <section className="ov-section">
                <h4>基础信息与执行规格</h4>
                <dl className="ov-kv">
                  <dt>成员 / 驱动</dt>
                  <dd>{run.memberId} / {run.adapter}</dd>
                  <dt>状态</dt>
                  <dd>{formatRunStatusLabel(run.status)}{run.reason ? ` (${run.reason})` : ''}</dd>
                  <dt>所属协作</dt>
                  <dd className="ov-mono">
                    <button type="button" className="ov-link-btn" onClick={() => void controller.selectCase(run.caseId)}>
                      {run.caseId}
                    </button>{' '}
                    (segment {run.segment})
                  </dd>
                  <dt>耗时 / 投递</dt>
                  <dd><LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} /> · {run.sendState}</dd>
                  {activityText ? (
                    <>
                      <dt>当前活动</dt>
                      <dd className="ov-mono" data-field="activity-text">{activityText}</dd>
                    </>
                  ) : null}
                  <dt>模型（Requested）</dt>
                  <dd className="ov-mono">{specs.requestedModel}{specs.requestedEffort ? ` (${specs.requestedEffort})` : ''}</dd>
                  <dt>模型（Observed）</dt>
                  <dd className="ov-mono">{specs.observedModel}{specs.observedEffort ? ` (${specs.observedEffort})` : ''}</dd>
                </dl>
              </section>

              <ReviewBasisSection basis={reviewBasis} />

              {usageDisplay ? (
                <section
                  className="ov-section ov-usage-bar"
                  data-section="usage-summary"
                  data-usage-source={usageDisplay.source}
                  data-usage-partial={usageDisplay.isPartial ? 'true' : undefined}
                >
                  <div className="ov-usage-row">
                    <span
                      className={`ov-badge ${usageDisplay.isPartial ? 'ov-tone-amber' : 'ov-tone-info'}`}
                      data-usage-partial={usageDisplay.isPartial ? 'true' : undefined}
                    >
                      {usageDisplay.badgeLabel}
                    </span>
                    {usageDisplay.metrics.map((metric) => (
                      <span
                        key={metric.key}
                        className="ov-chip"
                        data-usage-metric={metric.key}
                      >
                        {metric.label} {metric.valueText}
                      </span>
                    ))}
                  </div>
                </section>
              ) : null}

              {stopEvidence || diagnostics ? (
                <section className="ov-section" data-section="stop-evidence">
                  <h4>{stopEvidence ? '停稳证据（stopEvidence）' : '诊断信息'}</h4>
                  {stopEvidence ? (
                    <div className="ov-chips">
                      {STOP_EVIDENCE_KEYS.map((key) =>
                        stopEvidence[key] !== undefined ? (
                          <span
                            key={key}
                            className={`ov-badge ${key === 'residualRisk' && stopEvidence[key] ? 'ov-tone-red' : 'ov-tone-neutral'}`}
                          >
                            {key}: {String(stopEvidence[key])}
                          </span>
                        ) : null,
                      )}
                      {run.result?.['endTurnReceived'] !== undefined ? (
                        <span className="ov-badge ov-tone-info">endTurnReceived: {String(run.result['endTurnReceived'])}</span>
                      ) : null}
                    </div>
                  ) : null}
                  {diagnostics ? (
                    <dl className="ov-kv ov-diag-kv" data-section="run-diagnostics">
                      {diagnostics.originalStatus ? (
                        <>
                          <dt>原始状态</dt>
                          <dd className="ov-mono" data-field="original-status">
                            {formatRunStatusLabel(diagnostics.originalStatus)}
                            {formatRunStatusLabel(diagnostics.originalStatus) !== diagnostics.originalStatus
                              ? ` (${diagnostics.originalStatus})`
                              : ''}
                          </dd>
                        </>
                      ) : null}
                      {diagnostics.originalReason ? (
                        <>
                          <dt>原始原因</dt>
                          <dd className="ov-mono" data-field="original-reason">{diagnostics.originalReason}</dd>
                        </>
                      ) : null}
                      {diagnostics.diagnosticMessage ? (
                        <>
                          <dt>诊断说明</dt>
                          <dd className="ov-diag-message" data-field="diagnostic-message">{diagnostics.diagnosticMessage}</dd>
                        </>
                      ) : null}
                    </dl>
                  ) : null}
                </section>
              ) : null}

              {warnings.length > 0 ? (
                <section className="ov-section" data-section="warnings">
                  <h4>告警（{warnings.length}）</h4>
                  <div className="ov-chips">
                    {warnings.map((w) => <span key={w} className="ov-badge ov-tone-amber">{w}</span>)}
                  </div>
                </section>
              ) : null}

              {toolSummary.totalCount > 0 ? (
                <section className="ov-section" data-section="tool-events">
                  <div className="ov-section-head">
                    <h4>工具调用轨迹（{toolSummary.totalCount}）</h4>
                    <button
                      type="button"
                      className="ov-btn ov-btn-ghost"
                      data-action="toggle-tool-events"
                      aria-expanded={toolEventsExpanded}
                      onClick={() => setToolEventsOverride(!toolEventsExpanded)}
                    >
                      {toolEventsExpanded
                        ? '收起工具轨迹'
                        : `展开全部 ${toolSummary.totalCount} 条轨迹`}
                    </button>
                  </div>
                  <div className="ov-chips" data-tool-summary="true">
                    {toolSummary.completedCount > 0 ? (
                      <span className="ov-badge ov-tone-green">完成 {toolSummary.completedCount}</span>
                    ) : null}
                    {toolSummary.runningCount > 0 ? (
                      <span className="ov-badge ov-tone-info">进行中 {toolSummary.runningCount}</span>
                    ) : null}
                    {toolSummary.failedCount > 0 ? (
                      <span className="ov-badge ov-tone-red">失败 {toolSummary.failedCount}</span>
                    ) : null}
                    {toolSummary.groups.map((grp) => (
                      <span
                        key={grp.category}
                        className="ov-chip"
                        data-tool-category-chip={grp.category}
                      >
                        {grp.label} {grp.count}
                      </span>
                    ))}
                  </div>
                  {toolEventsExpanded ? (
                    <div className="ov-tool-groups" data-tool-events-expanded="true">
                      {toolSummary.groups.map((grp) => (
                        <div
                          key={grp.category}
                          className="ov-tool-group"
                          data-tool-category={grp.category}
                        >
                          <div className="ov-tool-group-title">
                            <span>{grp.label}</span>
                            <span className="ov-subtle ov-mono">({grp.count})</span>
                          </div>
                          <ul className="ov-detail-list ov-tool-list">
                            {grp.events.map((ev) => (
                              <li key={`te-${ev.index}`} className="ov-tool-item">
                                <span className="ov-mono">
                                  {ev.title}
                                  {ev.status ? ` [${ev.status}]` : ''}
                                </span>
                                <span className={`ov-badge ${toolStatusBadgeTone(ev.statusBucket)}`}>
                                  {toolStatusBucketLabel(ev.statusBucket)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {run.beforeCount > 0 || run.afterCount > 0 || evidenceLines.length > 0 ? (
                <section className="ov-section" data-section="evidence">
                  <h4>
                    图像/视觉证据（前 {run.beforeCount} / 后 {run.afterCount}
                    {evidenceLines.length > 0 ? ` · 条目 ${evidenceLines.length}` : ''}）
                  </h4>
                  {evidenceLines.length > 0 ? (
                    <ul className="ov-detail-list">
                      {evidenceLines.map((line, idx) => <li key={`ev-${idx}`} className="ov-mono">{line}</li>)}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </>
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

          {snapshot.activeRunTab === 'diff' && diffTabMode ? (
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
      )}
    </div>
  );
}
