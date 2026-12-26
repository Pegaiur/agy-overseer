// packages/ui/src/components/CaseTemplateVisuals.tsx — Case 概览模板微图组件（blockingBlind 齐卷三态、review_loop 阶段轨、salon 席位共识矩阵）

import { useMemo } from 'react';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
} from '@ovsr/protocol/ui';
import type { UiBlindHiddenSets } from '../blind-visibility.ts';
import {
  deriveBlockingBlindVisual,
  deriveReviewLoopRail,
  deriveSalonConsensusMatrix,
} from '../template-visuals.ts';

export interface CaseTemplateVisualsProps {
  readonly compact: BoardCompactCaseProjection;
  readonly full: BoardCaseDetailProjection | null;
  readonly blindSets: UiBlindHiddenSets;
}

export function CaseTemplateVisuals({ compact, full, blindSets }: CaseTemplateVisualsProps) {
  const blindVisual = useMemo(
    () => deriveBlockingBlindVisual(compact, full),
    [compact, full],
  );
  const reviewRail = useMemo(
    () => (full ? deriveReviewLoopRail(compact, full, blindSets) : null),
    [compact, full, blindSets],
  );
  const salonMatrix = useMemo(
    () => (full ? deriveSalonConsensusMatrix(compact, full, blindSets) : null),
    [compact, full, blindSets],
  );

  if (!blindVisual && !reviewRail && !salonMatrix) {
    return null;
  }

  return (
    <>
      {blindVisual ? (
        <section
          className="ov-section ov-tpl-visual"
          data-template-visual="blocking-blind"
          data-blind-state={blindVisual.state}
        >
          <div className="ov-section-head">
            <h4>🔒 盲审齐卷进度</h4>
            <span className={`ov-badge ov-tone-${blindVisual.stateTone}`}>
              {blindVisual.stateLabel}
            </span>
          </div>

          <div className="ov-blind-steps" role="list" aria-label="盲审齐卷三态">
            {blindVisual.steps.map((step) => (
              <span
                key={step.state}
                role="listitem"
                data-blind-step={step.state}
                data-active={String(step.active)}
                className={`ov-blind-step${step.active ? ` is-active ov-tone-${blindVisual.stateTone}` : ''}`}
              >
                {step.label}
              </span>
            ))}
          </div>

          <div className="ov-blind-progress-meta">
            <span className="ov-mono">
              已交卷 {blindVisual.submittedCount} / 总席位 {blindVisual.totalSeats}
              {blindVisual.totalSeats > 0 ? ` (${blindVisual.progressPercent}%)` : ''}
            </span>
            <div className="ov-chips">
              {blindVisual.inFlightCount > 0 ? (
                <span className="ov-chip">评审中 {blindVisual.inFlightCount}</span>
              ) : null}
              {blindVisual.incompleteCount > 0 ? (
                <span className="ov-badge ov-tone-red">异常/中断 {blindVisual.incompleteCount}</span>
              ) : null}
              {blindVisual.pendingCount > 0 ? (
                <span className="ov-chip">待命 {blindVisual.pendingCount}</span>
              ) : null}
            </div>
          </div>

          <div
            className="ov-blind-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={Math.max(1, blindVisual.totalSeats)}
            aria-valuenow={blindVisual.submittedCount}
            aria-label="盲审席位交卷进度"
          >
            <div
              className={`ov-blind-fill ov-tone-${blindVisual.stateTone}`}
              style={{ width: `${blindVisual.progressPercent}%` }}
            />
          </div>

          {blindVisual.seats.length > 0 ? (
            <div className="ov-chips" data-blind-seats="true">
              {blindVisual.seats.map((seat) => (
                <span
                  key={seat.memberId}
                  className={`ov-badge ov-tone-${seat.tone}`}
                  data-blind-seat={seat.memberId}
                  data-blind-seat-status={seat.status}
                >
                  🔒 {seat.memberId} · {seat.label}
                </span>
              ))}
            </div>
          ) : (
            <p className="ov-muted">尚未解析到目标盲审席位列表。</p>
          )}
        </section>
      ) : null}

      {reviewRail ? (
        <section className="ov-section ov-tpl-visual" data-template-visual="review-loop-rail">
          <div className="ov-section-head">
            <h4>评审闭环阶段轨</h4>
            <span className="ov-subtle ov-mono">共 {reviewRail.nodes.length} 阶段</span>
          </div>
          {reviewRail.nodes.length === 0 ? (
            <p className="ov-muted">尚未产生实现或评审阶段记录。</p>
          ) : (
            <div className="ov-rail-track" role="list" aria-label="评审闭环阶段轨">
              {reviewRail.nodes.map((node, idx) => (
                <div key={`${node.code}-${idx}`} className="ov-rail-step" role="listitem">
                  {idx > 0 ? (
                    <span className="ov-rail-arrow" aria-hidden="true">→</span>
                  ) : null}
                  <div
                    className={`ov-rail-node${node.blindHidden ? ' is-blind' : ''}`}
                    data-rail-node={node.code}
                    data-rail-kind={node.kind}
                    data-blind-hidden={String(node.blindHidden)}
                  >
                    <div className="ov-rail-node-head">
                      <strong className="ov-mono">{node.code}</strong>
                      <span className="ov-subtle">{node.label}</span>
                      {node.kind === 'implement' && node.runCount > 1 ? (
                        <span className="ov-chip" data-rail-runs={String(node.runCount)}>
                          {node.runCount} 次
                        </span>
                      ) : null}
                      {node.kind === 'review' && node.seatCount > 1 ? (
                        <span className="ov-chip" data-rail-seats={String(node.seatCount)}>
                          {node.seatCount} 席
                        </span>
                      ) : null}
                      {node.blindHidden ? <span aria-label="盲审屏蔽">🔒</span> : null}
                    </div>
                    <div className="ov-rail-node-meta">
                      <span className="ov-seat-status">
                        <span className={`ov-status-dot ${node.dotClass}`} aria-hidden="true" />
                        <span>{node.statusLabel}</span>
                      </span>
                      {!node.blindHidden && node.verdict && node.verdictLabel && node.verdictTone ? (
                        <span
                          className={`ov-badge ov-tone-${node.verdictTone}`}
                          data-rail-verdict={node.verdict}
                        >
                          {node.verdictLabel}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {salonMatrix ? (
        <section
          className="ov-section ov-tpl-visual"
          data-template-visual="salon-matrix"
          data-consensus-mode={salonMatrix.mode}
          data-salon-phase={salonMatrix.phase}
          data-salon-round={String(salonMatrix.currentRound)}
          data-latest-segment={String(salonMatrix.latestSegment)}
        >
          <div className="ov-section-head">
            <h4>多席沙龙共识矩阵</h4>
            <div className="ov-chips">
              <span className="ov-badge ov-tone-info">{salonMatrix.modeLabel}</span>
              <span className="ov-chip">{salonMatrix.roundLabel}</span>
              <span className="ov-chip">seg #{salonMatrix.latestSegment}</span>
              <span
                className="ov-badge ov-tone-green"
                data-consensus-count={String(salonMatrix.consentedCount)}
                data-participant-count={String(salonMatrix.totalParticipants)}
              >
                已共识 {salonMatrix.consentedCount} / {salonMatrix.totalParticipants}
              </span>
            </div>
          </div>

          {salonMatrix.rows.length === 0 ? (
            <p className="ov-muted">暂无沙龙席位记录。</p>
          ) : (
            <div className="ov-matrix-wrap">
              <table className="ov-matrix-table">
                <thead>
                  <tr>
                    <th>席位 / 角色</th>
                    <th>当前轮（{salonMatrix.roundLabel}）</th>
                    <th>公开总发言</th>
                  </tr>
                </thead>
                <tbody>
                  {salonMatrix.rows.map((row) => (
                    <tr
                      key={row.memberId}
                      data-matrix-seat={row.memberId}
                      data-matrix-status={row.status}
                      data-matrix-participant={String(row.isParticipant)}
                    >
                      <td>
                        <div className="ov-matrix-seat-cell">
                          <strong>{row.displayName}</strong>
                          <span className="ov-chip">{row.role}</span>
                          {!row.isParticipant ? (
                            <span className="ov-chip" data-matrix-nonvoting="true">
                              顾问席（不计票）
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <span className={`ov-badge ov-tone-${row.statusTone}`}>
                          {row.statusLabel}
                        </span>
                      </td>
                      <td className="ov-mono">{row.publicPostCount} 帖</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </>
  );
}
