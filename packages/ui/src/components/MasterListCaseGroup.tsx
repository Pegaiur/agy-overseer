// packages/ui/src/components/MasterListCaseGroup.tsx — 方案 B（紧凑附庸清单）：母 Case 聚合下属 Worker 运行行与历史折叠条

import type { KeyboardEvent } from 'react';
import type { BoardRunProjection } from '@ovsr/protocol/ui';
import { BLIND_MASK_NOTICE } from '../blind-visibility.ts';
import {
  canStopCase,
  extractSuggestedActions,
  formatCaseTemplateLabel,
  formatRunStatusLabel,
  isActiveRun,
  isEphemeralBoardRun,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
} from '../formatters.ts';
import {
  formatCaseExitReasonLabel,
  formatCaseExitSummary,
  formatRunCardSummary,
} from '../reason-labels.ts';
import type { CaseGroupEntry } from '../state-store.ts';
import { LiveElapsed, LiveTime } from './live-clock.tsx';
import { AlertIcon, ChevronIcon, LockIcon, StopIcon } from './MasterListIcons.tsx';

export interface CaseGroupCardProps {
  readonly entry: CaseGroupEntry;
  readonly caseSelected: boolean;
  readonly selectedRunId: string | null;
  readonly isHistory: boolean;
  readonly isRunBlindHidden: (run: BoardRunProjection) => boolean;
  readonly onSelectCase: () => void;
  readonly onStopCase: () => void;
  readonly onCaseKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
  readonly onSelectRun: (runId: string) => void;
  readonly onStopRun: (runId: string) => void;
  readonly onRunKeyDown: (run: BoardRunProjection) => (ev: KeyboardEvent<HTMLElement>) => void;
  readonly onToggleHistoricalRuns: () => void;
}

function resolveRunStatusTone(status: BoardRunProjection['status']): string {
  if (status === 'running' || status === 'starting' || status === 'stopping') {
    return 'ov-tone-info';
  }
  if (status === 'completed') return 'ov-tone-green';
  if (status === 'unknown' || status === 'failed') return 'ov-tone-red';
  return 'ov-tone-amber';
}

function resolveRunDotClass(run: BoardRunProjection): string {
  if (isActiveRun(run)) return 'ov-pulse-dot';
  if (run.status === 'completed') return 'ov-status-dot dot-ok';
  if (run.status === 'unknown' || run.status === 'failed') return 'ov-status-dot dot-err';
  if (run.status === 'blocked') return 'ov-status-dot dot-warn';
  return 'ov-status-dot dot-muted';
}

interface NestedRunRowProps {
  readonly run: BoardRunProjection;
  readonly parentCaseId: string;
  readonly blindHidden: boolean;
  readonly selected: boolean;
  readonly isHistoryRow: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}

function NestedRunRow({
  run,
  parentCaseId,
  blindHidden,
  selected,
  isHistoryRow,
  onSelect,
  onStop,
  onKeyDown,
}: NestedRunRowProps) {
  const ephemeral = isEphemeralBoardRun(run);
  const statusTone = resolveRunStatusTone(run.status);
  const summaryText = formatRunCardSummary(run, blindHidden);
  const summaryTitle = blindHidden
    ? undefined
    : run.reason && !summaryText.includes(run.reason)
      ? `${summaryText} (${run.reason})`
      : summaryText;

  return (
    <article
      className={`ov-roster-row${selected ? ' is-selected' : ''}${blindHidden ? ' is-blind-hidden' : ''}${isHistoryRow ? ' is-history' : ''}`}
      data-card-key={`run:${run.runId}`}
      data-run-id={run.runId}
      data-nested-run="true"
      data-parent-case-id={parentCaseId}
      data-status={run.status}
      data-ephemeral={String(ephemeral)}
      data-blind-hidden={String(blindHidden)}
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <span className="ov-roster-dot" aria-hidden="true">
        <span className={resolveRunDotClass(run)} />
      </span>

      <div className="ov-roster-main">
        <div className="ov-roster-line1">
          <span className="ov-roster-member">{run.memberId}</span>
          <span className="ov-roster-adapter">{run.adapter}</span>
          <span className="ov-chip ov-run-segment" data-run-segment={String(run.segment)}>
            s{run.segment}
          </span>
          <span className={`ov-badge ${statusTone}`} data-status-badge={run.status}>
            {formatRunStatusLabel(run.status)}
          </span>
          {ephemeral ? <span className="ov-badge ov-tone-neutral">临时轮</span> : null}
          {blindHidden ? (
            <span className="ov-badge ov-badge-blind">
              <LockIcon />
              盲审
            </span>
          ) : null}
          {!blindHidden && typeof run.changedCount === 'number' && run.changedCount > 0 ? (
            <span className="ov-chip">
              {run.changedCount} 文件 (+{run.addedCount ?? 0}/-{run.deletedCount ?? 0})
            </span>
          ) : null}
        </div>
        {blindHidden ? (
          <div className="ov-roster-line2 ov-blind-notice">{BLIND_MASK_NOTICE}</div>
        ) : (
          <div className="ov-roster-line2" title={summaryTitle}>
            {summaryText}
          </div>
        )}
      </div>

      <div className="ov-roster-right">
        <span className="ov-roster-elapsed">
          <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} />
        </span>
        {run.canStop ? (
          <button
            type="button"
            className="ov-btn ov-btn-danger ov-btn-icon ov-btn-icon-sm"
            data-action="stop-run"
            data-run-id={run.runId}
            aria-label="停止运行"
            title="停止运行"
            onClick={(ev) => {
              ev.stopPropagation();
              onStop();
            }}
          >
            <StopIcon size={10} />
          </button>
        ) : null}
      </div>
    </article>
  );
}

export function CaseGroupCard({
  entry,
  caseSelected,
  selectedRunId,
  isHistory,
  isRunBlindHidden,
  onSelectCase,
  onStopCase,
  onCaseKeyDown,
  onSelectRun,
  onStopRun,
  onRunKeyDown,
  onToggleHistoricalRuns,
}: CaseGroupCardProps) {
  const { caseItem, activeRuns, historicalRuns, historicalExpanded, totalRunCount } = entry;
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  const exitSummary = formatCaseExitSummary(caseItem);
  const caseReasonLabel =
    !exitSummary && caseItem.reason ? formatCaseExitReasonLabel(caseItem.reason) : null;
  const unresolved = resolveUnresolvedRunIds(caseItem);
  const suggested = extractSuggestedActions(caseItem);
  const timePrefix =
    caseItem.state === 'closed' ? '结案' : exitDisplay ? exitDisplay.timePrefix : '更新';
  const timeIso = caseItem.closedAt ?? caseItem.updatedAt;
  const hasRoster = activeRuns.length > 0 || historicalRuns.length > 0;
  const summaryLine = exitSummary
    ? `出点原因：${exitSummary.text}`
    : caseReasonLabel
      ? `状态说明：${caseReasonLabel}`
      : hasRoster
        ? null
        : `项目 ${caseItem.projectId} · rev=${caseItem.revision} · segment=${caseItem.segment}`;
  const summaryTitle = exitSummary ? exitSummary.rawTitle : (caseItem.reason ?? undefined);

  return (
    <div
      className={`ov-case-group ov-case-state-${caseItem.state}${caseSelected ? ' has-head-selected' : ''}${entry.hasSelectedChild ? ' has-child-selected' : ''}${isHistory ? ' is-history' : ''}`}
      data-case-group={caseItem.caseId}
      data-case-state={caseItem.state}
      data-exit-class={exitDisplay?.exitClass}
    >
      <article
        className={`ov-case-group-head${caseSelected ? ' is-selected' : ''}`}
        data-card-key={`case:${caseItem.caseId}`}
        data-case-id={caseItem.caseId}
        data-case-state={caseItem.state}
        data-revision={String(caseItem.revision)}
        data-exit-class={exitDisplay?.exitClass}
        tabIndex={0}
        aria-selected={caseSelected}
        onClick={onSelectCase}
        onKeyDown={onCaseKeyDown}
      >
        <div className="ov-case-group-top">
          <div className="ov-card-title-wrap">
            <span className="ov-card-title">{caseItem.title || caseItem.caseId}</span>
            <span className="ov-badge ov-badge-template">
              {formatCaseTemplateLabel(caseItem.template)}
            </span>
            {caseItem.state === 'running' ? (
              <span className="ov-badge ov-tone-info">
                <span className="ov-pulse-dot" aria-hidden="true" />
                运行中
              </span>
            ) : exitDisplay ? (
              <span
                className={`ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`}
                data-exit-class={exitDisplay.exitClass}
              >
                {exitDisplay.meta.badge}
              </span>
            ) : caseItem.state === 'closed' ? (
              <span className="ov-badge ov-tone-neutral">已结案</span>
            ) : null}
            {caseItem.blindReviewPending ? (
              <span className="ov-badge ov-badge-blind">
                <LockIcon />
                盲审保护
              </span>
            ) : null}
          </div>

          <div className="ov-case-group-head-right">
            <span className="ov-card-meta">
              <LiveTime iso={timeIso} prefix={timePrefix} />
            </span>
            {canStopCase(caseItem) ? (
              <button
                type="button"
                className="ov-btn ov-btn-danger ov-btn-icon"
                data-action="stop-case"
                data-case-id={caseItem.caseId}
                aria-label="停止协作"
                title="停止协作"
                onClick={(ev) => {
                  ev.stopPropagation();
                  onStopCase();
                }}
              >
                <StopIcon size={11} />
              </button>
            ) : null}
          </div>
        </div>

        {summaryLine ? (
          <p className="ov-card-summary" title={summaryTitle}>
            {summaryLine}
          </p>
        ) : null}

        <div className="ov-case-group-meta">
          <div className="ov-chips">
            <span className="ov-chip">{caseItem.projectId}</span>
            <span className="ov-chip">
              rev={caseItem.revision} · 剩余 {caseItem.remainingRuns}
            </span>
            {totalRunCount > 0 ? (
              <span className="ov-chip" data-case-run-count={String(totalRunCount)}>
                {activeRuns.length > 0
                  ? `活跃 ${activeRuns.length} / 共 ${totalRunCount} 运行`
                  : `共 ${totalRunCount} 次运行`}
              </span>
            ) : null}
            {unresolved.length > 0 ? (
              <span
                className="ov-badge ov-tone-red"
                data-unresolved-count={String(unresolved.length)}
              >
                <AlertIcon />
                未停稳占位 {unresolved.length}
              </span>
            ) : null}
            {suggested.slice(0, 2).map((act) => (
              <span
                key={act.action}
                className="ov-badge ov-suggested-chip"
                data-suggested-action={act.action}
              >
                {act.label}
              </span>
            ))}
          </div>
        </div>
      </article>

      {hasRoster ? (
        <div className="ov-compact-roster" data-case-roster={caseItem.caseId}>
          {activeRuns.map((run) => (
            <NestedRunRow
              key={run.runId}
              run={run}
              parentCaseId={caseItem.caseId}
              blindHidden={isRunBlindHidden(run)}
              selected={selectedRunId === run.runId}
              isHistoryRow={false}
              onSelect={() => onSelectRun(run.runId)}
              onStop={() => onStopRun(run.runId)}
              onKeyDown={onRunKeyDown(run)}
            />
          ))}

          {historicalRuns.length > 0 ? (
            <>
              <button
                type="button"
                className="ov-roster-fold"
                data-action="toggle-case-runs"
                data-case-id={caseItem.caseId}
                aria-expanded={historicalExpanded}
                onClick={onToggleHistoricalRuns}
              >
                <span className="ov-roster-fold-left">
                  <ChevronIcon expanded={historicalExpanded} size={11} />
                  <span>已结束运行 {historicalRuns.length} 条</span>
                </span>
                <span className="ov-roster-fold-hint">
                  {historicalExpanded ? '收起' : '展开'}
                </span>
              </button>

              {historicalExpanded
                ? historicalRuns.map((run) => (
                    <NestedRunRow
                      key={run.runId}
                      run={run}
                      parentCaseId={caseItem.caseId}
                      blindHidden={isRunBlindHidden(run)}
                      selected={selectedRunId === run.runId}
                      isHistoryRow={true}
                      onSelect={() => onSelectRun(run.runId)}
                      onStop={() => onStopRun(run.runId)}
                      onKeyDown={onRunKeyDown(run)}
                    />
                  ))
                : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
