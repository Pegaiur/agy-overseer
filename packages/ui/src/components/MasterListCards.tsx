// packages/ui/src/components/MasterListCards.tsx — 主列表协作卡（CaseCardItem）与运行卡（RunCardItem，含模板/轮段/非盲审标题与直达跳转）

import type { KeyboardEvent } from 'react';
import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import {
  canStopCase,
  extractSuggestedActions,
  formatCasePolicyBadge,
  formatCaseTemplateLabel,
  formatRunStatusLabel,
  formatWorkerRuntimeStateLabel,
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
import { LiveElapsed, LiveTime } from './live-clock.tsx';
import { AlertIcon, ArrowUpRightIcon, StopIcon } from './MasterListIcons.tsx';

export interface CaseCardItemProps {
  readonly caseItem: BoardCompactCaseProjection;
  readonly selected: boolean;
  readonly isAnchor: boolean;
  readonly isHistory: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}

export function CaseCardItem({
  caseItem,
  selected,
  isAnchor,
  isHistory,
  onSelect,
  onStop,
  onKeyDown,
}: CaseCardItemProps) {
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
  const anchorKey = `case:${caseItem.caseId}`;

  return (
    <article
      className={`ov-card ov-case-card ov-case-state-${caseItem.state}${selected ? ' is-selected' : ''}${isAnchor ? ' is-popover-anchor' : ''}${isHistory ? ' is-history' : ''}`}
      data-card-key={anchorKey}
      data-anchor-key={anchorKey}
      data-case-id={caseItem.caseId}
      data-case-state={caseItem.state}
      data-entity-kind={caseItem.entityKind}
      data-room-policy={caseItem.policy ?? undefined}
      data-worker-persistent={isPersistentWorker ? 'true' : undefined}
      data-worker-runtime-state={workerMeta?.runtimeState}
      data-worker-leased-case={workerMeta?.leasedCaseId ?? undefined}
      data-revision={String(caseItem.revision)}
      data-exit-class={exitDisplay?.exitClass}
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <div className="ov-card-header">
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
        <div className="ov-card-meta-actions">
          <div className="ov-card-meta">
            <LiveTime iso={timeIso} prefix={timePrefix} />
          </div>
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
                onStop();
              }}
            >
              <StopIcon size={11} />
            </button>
          ) : null}
        </div>
      </div>

      <p
        className="ov-card-summary"
        title={exitSummary ? exitSummary.rawTitle : (caseItem.reason ?? undefined)}
      >
        {exitSummary
          ? `出点原因：${exitSummary.text}`
          : caseReasonLabel
            ? `状态说明：${caseReasonLabel}`
            : `项目 ${caseItem.projectId} · rev=${caseItem.revision} · segment=${caseItem.segment}`}
      </p>

      <div className="ov-card-footer">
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
                <span className="ov-chip ov-tone-amber" data-worker-lease={workerMeta.leasedCaseId}>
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
          {unresolved.length > 0 ? (
            <span className="ov-badge ov-tone-red" data-unresolved-count={String(unresolved.length)}>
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
  );
}

export interface RunCardItemProps {
  readonly run: BoardRunProjection;
  readonly parentCase?: BoardCompactCaseProjection;
  readonly selected: boolean;
  readonly isAnchor: boolean;
  readonly isHistory: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onOpenParentCase: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}

export function RunCardItem({
  run,
  parentCase,
  selected,
  isAnchor,
  isHistory,
  onSelect,
  onStop,
  onOpenParentCase,
  onKeyDown,
}: RunCardItemProps) {
  const ephemeral = isEphemeralBoardRun(run);
  const resolvedTemplate = run.caseTemplate ?? parentCase?.template;
  const visibleCaseTitle =
    typeof run.caseTitle === 'string' && run.caseTitle.trim().length > 0
      ? run.caseTitle.trim()
      : typeof parentCase?.title === 'string' && parentCase.title.trim().length > 0
        ? parentCase.title.trim()
        : null;

  const runSummary = formatRunCardSummary(run);
  const runSummaryTitle =
    run.reason && !runSummary.includes(run.reason)
      ? `${runSummary} (${run.reason})`
      : runSummary;

  const statusTone =
    run.status === 'running' || run.status === 'starting' || run.status === 'stopping'
      ? 'ov-tone-info'
      : run.status === 'completed'
        ? 'ov-tone-green'
        : run.status === 'unknown' || run.status === 'failed'
          ? 'ov-tone-red'
          : 'ov-tone-amber';
  const anchorKey = `run:${run.runId}`;

  return (
    <article
      className={`ov-card ov-run-card${selected ? ' is-selected' : ''}${isAnchor ? ' is-popover-anchor' : ''}${isHistory ? ' is-history' : ''}`}
      data-card-key={anchorKey}
      data-anchor-key={anchorKey}
      data-run-id={run.runId}
      data-status={run.status}
      data-ephemeral={String(ephemeral)}
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <div className="ov-card-header">
        <div className="ov-card-title-wrap">
          <span className="ov-card-title">
            {run.memberId} · {run.adapter}
          </span>
          {resolvedTemplate ? (
            <span
              className="ov-badge ov-badge-template"
              data-run-case-template={resolvedTemplate}
            >
              {parentCase ? formatCasePolicyBadge(parentCase) : formatCaseTemplateLabel(resolvedTemplate)}
            </span>
          ) : null}
          {parentCase?.entityKind === 'legacy_v5' ? (
            <span className="ov-badge ov-tone-neutral" data-legacy-v5="true">
              V5 历史
            </span>
          ) : null}
          <span className="ov-chip ov-run-segment" data-run-segment={String(run.segment)}>
            s{run.segment}
          </span>
          <span className={`ov-badge ${statusTone}`} data-status-badge={run.status}>
            {formatRunStatusLabel(run.status)}
          </span>
          {ephemeral ? <span className="ov-badge ov-tone-neutral">临时轮</span> : null}
        </div>
        <div className="ov-card-meta-actions">
          <div className="ov-card-meta">
            <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} />
            <span aria-hidden="true">·</span>
            <LiveTime iso={run.updatedAt} />
          </div>
          {run.canStop ? (
            <button
              type="button"
              className="ov-btn ov-btn-danger ov-btn-icon"
              data-action="stop-run"
              data-run-id={run.runId}
              aria-label="停止运行"
              title="停止运行"
              onClick={(ev) => {
                ev.stopPropagation();
                onStop();
              }}
            >
              <StopIcon size={11} />
            </button>
          ) : null}
        </div>
      </div>

      {visibleCaseTitle ? (
        <div className="ov-run-case-ref" data-run-case-title="true" title={visibleCaseTitle}>
          {visibleCaseTitle}
        </div>
      ) : null}

      <p className="ov-card-summary" title={runSummaryTitle}>
        {runSummary}
      </p>
      <div className="ov-card-footer">
        <div className="ov-chips">
          <span className="ov-chip">
            {run.purpose}/{run.access}
          </span>
          {run.workerInstanceId && run.workerInstanceId !== run.caseId ? (
            <span
              className="ov-chip"
              data-run-worker-id={run.workerInstanceId}
              title={`由持久 Worker ${run.workerInstanceId} 借入执行`}
            >
              借入 · {run.workerInstanceId}
            </span>
          ) : null}
          {typeof run.changedCount === 'number' ? (
            <span className="ov-chip">
              变更 {run.changedCount} 文件 (+{run.addedCount ?? 0}/-{run.deletedCount ?? 0})
            </span>
          ) : null}
          {run.worktreeState ? (
            <span className="ov-chip">worktree:{run.worktreeState}</span>
          ) : null}
        </div>
        <div className="ov-card-actions">
          <button
            type="button"
            className="ov-btn ov-btn-ghost ov-btn-xs"
            data-action="open-parent-case"
            data-case-id={run.caseId}
            title={
              visibleCaseTitle
                ? `前往所属协作：${visibleCaseTitle}`
                : `前往所属协作 ${run.caseId}`
            }
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenParentCase();
            }}
          >
            <span>所属协作</span>
            <ArrowUpRightIcon />
          </button>
        </div>
      </div>
    </article>
  );
}
