// packages/ui/src/components/MasterListCaseGroup.tsx — 方案 B（紧凑附庸清单）：母 Case 聚合下属 Worker 运行行与历史折叠条

import type { KeyboardEvent } from 'react';
import type { BoardRunProjection } from '@ovsr/protocol/ui';
import {
  canStopCase,
  extractSuggestedActions,
  formatCasePolicyBadge,
  formatRunStatusLabel,
  formatWorkerRuntimeStateLabel,
  isActiveRun,
  isEphemeralBoardRun,
  isPersistentWorkerCase,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
  resolveWorkerRuntimeTone,
} from '../formatters.ts';
import {
  formatCaseExitReasonLabel,
  formatCaseExitSummary,
  formatRunCardSummary,
} from '../reason-labels.ts';
import type { CaseGroupEntry } from '../state-store.ts';
import { LiveElapsed, LiveTime } from './live-clock.tsx';
import { AlertIcon, ChevronIcon, StopIcon } from './MasterListIcons.tsx';

export interface CaseGroupCardProps {
  readonly entry: CaseGroupEntry;
  readonly caseSelected: boolean;
  readonly caseIsAnchor: boolean;
  readonly activeAnchorKey: string | null;
  readonly selectedRunId: string | null;
  readonly isHistory: boolean;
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
  readonly selected: boolean;
  readonly isAnchor: boolean;
  readonly isHistoryRow: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}

function NestedRunRow({
  run,
  parentCaseId,
  selected,
  isAnchor,
  isHistoryRow,
  onSelect,
  onStop,
  onKeyDown,
}: NestedRunRowProps) {
  const ephemeral = isEphemeralBoardRun(run);
  const statusTone = resolveRunStatusTone(run.status);
  const summaryText = formatRunCardSummary(run);
  const summaryTitle =
    run.reason && !summaryText.includes(run.reason)
      ? `${summaryText} (${run.reason})`
      : summaryText;
  const anchorKey = `run:${run.runId}`;

  return (
    <article
      className={`ov-roster-row${selected ? ' is-selected' : ''}${isAnchor ? ' is-popover-anchor' : ''}${isHistoryRow ? ' is-history' : ''}`}
      data-card-key={anchorKey}
      data-anchor-key={anchorKey}
      data-run-id={run.runId}
      data-nested-run="true"
      data-parent-case-id={parentCaseId}
      data-status={run.status}
      data-ephemeral={String(ephemeral)}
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
          {run.workerInstanceId && run.workerInstanceId !== parentCaseId ? (
            <span
              className="ov-chip"
              data-run-worker-id={run.workerInstanceId}
              title={`由持久 Worker ${run.workerInstanceId} 借入执行`}
            >
              借入 · {run.workerInstanceId}
            </span>
          ) : null}
          {typeof run.changedCount === 'number' && run.changedCount > 0 ? (
            <span className="ov-chip">
              {run.changedCount} 文件 (+{run.addedCount ?? 0}/-{run.deletedCount ?? 0})
            </span>
          ) : null}
        </div>
        <div className="ov-roster-line2" title={summaryTitle}>
          {summaryText}
        </div>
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
  caseIsAnchor,
  activeAnchorKey,
  selectedRunId,
  isHistory,
  onSelectCase,
  onStopCase,
  onCaseKeyDown,
  onSelectRun,
  onStopRun,
  onRunKeyDown,
  onToggleHistoricalRuns,
}: CaseGroupCardProps) {
  const { caseItem, activeRuns, historicalRuns, historicalExpanded, totalRunCount } = entry;
  const isPersistentWorker = isPersistentWorkerCase(caseItem);
  const workerMeta = isPersistentWorker ? caseItem.workerMeta! : null;
  const isLegacyV5 = caseItem.entityKind === 'legacy_v5';
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  const exitSummary = formatCaseExitSummary(caseItem);
  const caseReasonLabel =
    !exitSummary && caseItem.reason ? formatCaseExitReasonLabel(caseItem.reason) : null;
  const unresolved = resolveUnresolvedRunIds(caseItem);
  const suggested = extractSuggestedActions(caseItem);
  const timePrefix =
    caseItem.state === 'closed'
      ? isPersistentWorker
        ? '退役'
        : '结案'
      : exitDisplay
        ? exitDisplay.timePrefix
        : '更新';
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
  const caseAnchorKey = `case:${caseItem.caseId}`;

  return (
    <div
      className={`ov-case-group ov-case-state-${caseItem.state}${caseSelected ? ' has-head-selected' : ''}${entry.hasSelectedChild ? ' has-child-selected' : ''}${isHistory ? ' is-history' : ''}`}
      data-case-group={caseItem.caseId}
      data-case-state={caseItem.state}
      data-entity-kind={caseItem.entityKind}
      data-room-policy={caseItem.policy ?? undefined}
      data-worker-persistent={isPersistentWorker ? 'true' : undefined}
      data-worker-runtime-state={workerMeta?.runtimeState}
      data-worker-leased-case={workerMeta?.leasedCaseId ?? undefined}
      data-exit-class={exitDisplay?.exitClass}
    >
      <article
        className={`ov-case-group-head${caseSelected ? ' is-selected' : ''}${caseIsAnchor ? ' is-popover-anchor' : ''}`}
        data-card-key={caseAnchorKey}
        data-anchor-key={caseAnchorKey}
        data-case-id={caseItem.caseId}
        data-case-state={caseItem.state}
        data-entity-kind={caseItem.entityKind}
        data-worker-persistent={isPersistentWorker ? 'true' : undefined}
        data-worker-runtime-state={workerMeta?.runtimeState}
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
            {workerMeta ? (
              <>
                <span className="ov-badge ov-tone-info" data-worker-badge="persistent">
                  持久 Worker
                </span>
                <span
                  className={`ov-badge ${resolveWorkerRuntimeTone(workerMeta.runtimeState)}`}
                  data-worker-state-badge={workerMeta.runtimeState}
                >
                  {workerMeta.runtimeState === 'busy' ? (
                    <span className="ov-pulse-dot" aria-hidden="true" />
                  ) : null}
                  {formatWorkerRuntimeStateLabel(workerMeta.runtimeState)}
                </span>
              </>
            ) : (
              <>
                <span className="ov-badge ov-badge-template" data-policy-badge="true">
                  {formatCasePolicyBadge(caseItem)}
                </span>
                {isLegacyV5 ? (
                  <span className="ov-badge ov-tone-neutral" data-legacy-v5="true">
                    V5 历史
                  </span>
                ) : null}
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
              </>
            )}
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
            {workerMeta ? (
              <>
                <span className="ov-chip">
                  {workerMeta.profile && workerMeta.profile !== workerMeta.adapter
                    ? `${workerMeta.profile} · ${workerMeta.adapter}`
                    : workerMeta.adapter}
                </span>
                <span className="ov-chip">
                  rev={caseItem.revision} · s{caseItem.segment}
                </span>
                {workerMeta.leasedCaseId ? (
                  <span
                    className="ov-chip ov-tone-amber"
                    data-worker-lease={workerMeta.leasedCaseId}
                  >
                    借入房间 {workerMeta.leasedCaseId}
                    {workerMeta.leasedMemberId ? ` · ${workerMeta.leasedMemberId}` : ''}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="ov-chip">
                rev={caseItem.revision} · 剩余 {caseItem.remainingRuns}
              </span>
            )}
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
              selected={selectedRunId === run.runId}
              isAnchor={activeAnchorKey === `run:${run.runId}`}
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
                onClick={(ev) => {
                  ev.stopPropagation();
                  onToggleHistoricalRuns();
                }}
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
                      selected={selectedRunId === run.runId}
                      isAnchor={activeAnchorKey === `run:${run.runId}`}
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
