// packages/ui/src/components/RunOverviewTab.tsx — Run 详情「概览」Tab 内容区（基础规格、评审基准、用量、停稳诊断、告警、工具轨迹与视觉证据）

import type { BoardRunProjection } from '@ovsr/protocol/ui';
import {
  formatClockOrDate,
  formatLocalDateTime,
  formatRunStatusLabel,
  type RunExecutionSpecs,
} from '../formatters.ts';
import { formatRunReasonLabel } from '../reason-labels.ts';
import type { ReviewBasisDisplay } from '../review-basis.ts';
import type {
  AgyUsageSummaryDisplay,
  RunConfigDiagnosticsDisplay,
  RunDeliveryAssessmentDisplay,
  RunDiagnosticsDisplay,
  RunInteractionDisplay,
  RunLivenessDisplay,
  ToolEventStatusBucket,
  ToolEventsSummary,
} from '../run-observability.ts';
import { LiveElapsed } from './live-clock.tsx';
import { ReviewBasisSection } from './ReviewBasisSection.tsx';

const STOP_EVIDENCE_KEYS = [
  'protocolStop',
  'forced',
  'killExit',
  'exitSeen',
  'closeSeen',
  'residualRisk',
] as const;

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

export interface RunOverviewTabProps {
  readonly run: BoardRunProjection;
  readonly specs: RunExecutionSpecs;
  readonly activityText: string | null;
  readonly reviewBasis: ReviewBasisDisplay | null;
  readonly usageDisplay: AgyUsageSummaryDisplay | null;
  readonly stopEvidence: Readonly<Record<string, unknown>> | null;
  readonly diagnostics: RunDiagnosticsDisplay | null;
  readonly liveness?: RunLivenessDisplay | null;
  readonly configDiagnostics?: RunConfigDiagnosticsDisplay | null;
  readonly interaction?: RunInteractionDisplay | null;
  readonly deliveryAssessment?: RunDeliveryAssessmentDisplay | null;
  readonly warnings: readonly string[];
  readonly toolSummary: ToolEventsSummary;
  readonly toolEventsExpanded: boolean;
  readonly onToggleToolEvents: () => void;
  readonly evidenceLines: readonly string[];
  readonly onSelectCase: (caseId: string) => void;
}

export function RunOverviewTab({
  run,
  specs,
  activityText,
  reviewBasis,
  usageDisplay,
  stopEvidence,
  diagnostics,
  liveness = null,
  configDiagnostics = null,
  interaction = null,
  deliveryAssessment = null,
  warnings,
  toolSummary,
  toolEventsExpanded,
  onToggleToolEvents,
  evidenceLines,
  onSelectCase,
}: RunOverviewTabProps) {
  return (
    <>
      <section className="ov-section">
        <h4>基础信息与执行规格</h4>
        <dl className="ov-kv">
          <dt>成员 / 驱动</dt>
          <dd>
            {run.memberId} / {run.adapter}
          </dd>
          <dt>状态</dt>
          <dd title={run.reason ?? undefined}>
            {formatRunStatusLabel(run.status)}
            {run.reason ? ` · ${formatRunReasonLabel(run.reason)}` : ''}
          </dd>
          <dt>所属协作</dt>
          <dd className="ov-mono">
            <button
              type="button"
              className="ov-link-btn"
              onClick={() => onSelectCase(run.caseId)}
            >
              {run.caseId}
            </button>{' '}
            (segment {run.segment})
          </dd>
          <dt>耗时 / 投递</dt>
          <dd>
            <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} /> · {run.sendState}
          </dd>
          {activityText ? (
            <>
              <dt>当前活动</dt>
              <dd className="ov-mono" data-field="activity-text">
                {activityText}
              </dd>
            </>
          ) : null}
          <dt>模型（Requested）</dt>
          <dd className="ov-mono">
            {specs.requestedModel}
            {specs.requestedEffort ? ` (${specs.requestedEffort})` : ''}
          </dd>
          <dt>模型（Observed）</dt>
          <dd className="ov-mono">
            {specs.observedModel}
            {specs.observedEffort ? ` (${specs.observedEffort})` : ''}
          </dd>
        </dl>
      </section>

      <ReviewBasisSection basis={reviewBasis} />

      {deliveryAssessment ? (
        <section className="ov-section" data-section="delivery-assessment">
          <h4>写交付核验</h4>
          <div className="ov-chips">
            <span className={`ov-badge ov-tone-${deliveryAssessment.tone}`} data-field="delivery-effective">
              {deliveryAssessment.statusLabel}
            </span>
            {deliveryAssessment.reasonLabel ? (
              <span
                className="ov-chip"
                data-field="delivery-reason"
                title={deliveryAssessment.reason ?? undefined}
              >
                {deliveryAssessment.reasonLabel}
              </span>
            ) : null}
            {deliveryAssessment.reviewBasisKind ? (
              <span className="ov-chip ov-mono">依据 {deliveryAssessment.reviewBasisKind}</span>
            ) : null}
            {deliveryAssessment.hasChanges !== null ? (
              <span className="ov-chip">
                {deliveryAssessment.hasChanges ? '检测到变更' : '零变更'}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      {configDiagnostics ? (
        <section className="ov-section" data-section="config-diagnostics">
          <h4>配置核验与运行策略</h4>
          <dl className="ov-kv">
            {configDiagnostics.entries.map((entry) => {
              const allowedValues =
                entry.status !== 'confirmed' &&
                entry.allowedValues &&
                entry.allowedValues.length > 0
                  ? entry.allowedValues
                  : null;
              const isTruncated =
                allowedValues !== null &&
                (entry.allowedValuesTruncated === true ||
                  (entry.allowedValuesTotal !== undefined &&
                    entry.allowedValuesTotal > allowedValues.length));
              const truncationNote =
                allowedValues !== null && isTruncated
                  ? entry.allowedValuesTotal !== undefined &&
                    entry.allowedValuesTotal > allowedValues.length
                    ? `（已展示 ${allowedValues.length} / 共 ${entry.allowedValuesTotal} 项）`
                    : entry.allowedValuesTotal !== undefined
                      ? '（部分值文本已截断）'
                      : `（已截断，仅展示前 ${allowedValues.length} 项）`
                  : null;
              return (
                <div key={entry.key} style={{ display: 'contents' }}>
                  <dt>{entry.label}</dt>
                  <dd className="ov-mono" data-config-slot={entry.key}>
                    <span className={`ov-badge ov-tone-${entry.tone}`}>{entry.statusLabel}</span>{' '}
                    请求 {entry.requested ?? '—'} · 实测 {entry.observed ?? '—'}
                    {allowedValues ? (
                      <div
                        className="ov-subtle"
                        data-config-allowed-values={entry.key}
                        style={{ marginTop: 2, overflowWrap: 'anywhere' }}
                      >
                        可选值：{allowedValues.join(', ')}
                        {truncationNote}
                      </div>
                    ) : null}
                  </dd>
                </div>
              );
            })}
            {configDiagnostics.sandbox ? (
              <>
                <dt>宿主沙箱</dt>
                <dd className="ov-mono" data-field="observed-sandbox">
                  {configDiagnostics.sandbox}
                  {configDiagnostics.sandboxDetail?.networkAccess !== undefined
                    ? ` · 网络 ${configDiagnostics.sandboxDetail.networkAccess ? '开启' : '关闭'}`
                    : ''}
                  {configDiagnostics.sandboxDetail?.writableRootsCount !== undefined
                    ? ` · 可写根 ${configDiagnostics.sandboxDetail.writableRootsCount}`
                    : ''}
                </dd>
              </>
            ) : null}
            {configDiagnostics.gatewayState && configDiagnostics.gatewayStateLabel ? (
              <>
                <dt>Gateway 状态</dt>
                <dd data-field="gateway-state">
                  <span className={`ov-badge ov-tone-${configDiagnostics.gatewayTone ?? 'neutral'}`}>
                    {configDiagnostics.gatewayStateLabel}
                  </span>
                </dd>
              </>
            ) : null}
          </dl>
        </section>
      ) : null}

      {liveness ? (
        <section className="ov-section" data-section="run-liveness">
          <h4>协议活性与进展</h4>
          <dl className="ov-kv">
            {liveness.phase ? (
              <>
                <dt>活性阶段</dt>
                <dd className="ov-mono" data-field="liveness-phase">
                  {liveness.phase}
                </dd>
              </>
            ) : null}
            {liveness.lastFrameAt ? (
              <>
                <dt>最近帧时间</dt>
                <dd
                  className="ov-mono"
                  data-field="liveness-last-frame"
                  title={formatLocalDateTime(liveness.lastFrameAt)}
                >
                  {formatClockOrDate(liveness.lastFrameAt)}
                </dd>
              </>
            ) : null}
            {liveness.lastProgressAt ? (
              <>
                <dt>最近有效进展</dt>
                <dd
                  className="ov-mono"
                  data-field="liveness-last-progress"
                  title={formatLocalDateTime(liveness.lastProgressAt)}
                >
                  {formatClockOrDate(liveness.lastProgressAt)}
                </dd>
              </>
            ) : null}
            {liveness.remoteState ? (
              <>
                <dt>远端探活状态</dt>
                <dd className="ov-mono" data-field="liveness-remote-state">
                  {liveness.remoteState}
                  {liveness.lastProbeAt ? `（${formatClockOrDate(liveness.lastProbeAt)}）` : ''}
                </dd>
              </>
            ) : null}
            {liveness.silenceExtensionsUsed !== null ? (
              <>
                <dt>静默续窗次数</dt>
                <dd className="ov-mono" data-field="liveness-silence-extensions">
                  {liveness.silenceExtensionsUsed}
                </dd>
              </>
            ) : null}
          </dl>
        </section>
      ) : null}

      {interaction ? (
        <section className="ov-section" data-section="run-interaction">
          <h4>交互拒收诊断</h4>
          <div className="ov-chips">
            <span
              className={`ov-badge ${interaction.tripped ? 'ov-tone-red' : 'ov-tone-amber'}`}
              data-field="interaction-total-denied"
            >
              累计拒收 {interaction.totalDenied}
            </span>
            <span className="ov-chip" data-field="interaction-consecutive-denied">
              连续拒收 {interaction.consecutiveDenied}
            </span>
            {interaction.writeDenied !== null ? (
              <span
                className={`ov-chip ${interaction.writeDenied > 0 ? 'ov-tone-red' : ''}`}
                data-field="interaction-write-denied"
              >
                写类拒收 {interaction.writeDenied}
              </span>
            ) : null}
            {interaction.lastDeniedTool ? (
              <span className="ov-chip ov-mono" data-field="interaction-last-tool">
                最近工具 {interaction.lastDeniedTool}
              </span>
            ) : null}
            {interaction.tripped ? (
              <span className="ov-badge ov-tone-red" data-field="interaction-tripped">
                已触发熔断
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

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
              <span key={metric.key} className="ov-chip" data-usage-metric={metric.key}>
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
                <span className="ov-badge ov-tone-info">
                  endTurnReceived: {String(run.result['endTurnReceived'])}
                </span>
              ) : null}
            </div>
          ) : null}
          {diagnostics ? (
            <dl className="ov-kv ov-diag-kv" data-section="run-diagnostics">
              {diagnostics.originalStatus ? (
                <>
                  <dt>原始状态</dt>
                  <dd
                    className="ov-mono"
                    data-field="original-status"
                    title={diagnostics.originalStatus}
                  >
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
                  <dd
                    className="ov-mono"
                    data-field="original-reason"
                    title={diagnostics.originalReason}
                  >
                    {formatRunReasonLabel(diagnostics.originalReason)}
                  </dd>
                </>
              ) : null}
              {diagnostics.diagnosticMessage ? (
                <>
                  <dt>诊断说明</dt>
                  <dd className="ov-diag-message" data-field="diagnostic-message">
                    {diagnostics.diagnosticMessage}
                  </dd>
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
            {warnings.map((w) => (
              <span key={w} className="ov-badge ov-tone-amber">
                {w}
              </span>
            ))}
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
              onClick={onToggleToolEvents}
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
              {evidenceLines.map((line, idx) => (
                <li key={`ev-${idx}`} className="ov-mono">
                  {line}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
