// packages/ui/src/components/CaseDetailView.tsx — Case 详情（窄栏防失明返回条、4 语义 Tab、等待/占位红框与盲审闭环遮罩）

import { useMemo } from 'react';
import {
  isTerminalRunStatus,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
} from '@ovsr/protocol/ui';
import {
  BLIND_MASK_NOTICE,
  computeBlindHiddenSets,
  extractLatestVisibleAskHumanQuestion,
  isPostBlindHidden,
  isRunBlindHidden,
} from '../blind-visibility.ts';
import type { BoardController } from '../controller.ts';
import {
  extractSuggestedActions,
  formatCaseTemplateLabel,
  formatRunStatusLabel,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
} from '../formatters.ts';
import type { BoardCaseTab, BoardViewSnapshot } from '../state-store.ts';
import { LiveTime, NarrowDrillBar } from './live-clock.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

export interface CaseDetailViewProps {
  readonly caseId: string;
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

function readPostBodyText(payload: Readonly<Record<string, unknown>>): string {
  for (const key of ['text', 'summary', 'question', 'message', 'activityText'] as const) {
    const val = payload[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
}

export function CaseDetailView({ caseId, snapshot, controller }: CaseDetailViewProps) {
  const full: BoardCaseDetailProjection | null = snapshot.caseDetails[caseId] ?? null;
  const compact: BoardCompactCaseProjection | null =
    full ?? snapshot.cases.find((c) => c.caseId === caseId) ?? null;

  const blindSets = useMemo(() => {
    if (!full) {
      return {
        unpublishedSolicitIds: new Set<number>(),
        hiddenPostIds: new Set<number>(),
        hiddenRunIds: new Set<string>(),
      };
    }
    return computeBlindHiddenSets(full.posts, full.runs, full);
  }, [full]);

  const drillBar = (
    <NarrowDrillBar
      kind="case"
      backLabel="← 返回列表"
      crumb={caseId}
      snapshot={snapshot}
      onBack={() => controller.goBackNarrow()}
    />
  );

  if (!compact) {
    return (
      <div className="ov-case-detail" data-detail-case-id={caseId}>
        {drillBar}
        <div className="ov-detail-body">
          <div className="ov-detail-empty">
            {snapshot.detailError ? '协作详情加载失败，请返回列表或重试。' : '协作详情加载中…'}
            {snapshot.detailError ? (
              <div style={{ marginTop: 8 }}>
                <button type="button" className="ov-btn" onClick={() => void controller.selectCase(caseId)}>
                  重试加载
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const exitDisplay = resolveCaseExitDisplay(compact);
  const unresolvedIds = resolveUnresolvedRunIds(compact);
  const suggested = extractSuggestedActions(compact);
  const postsIncomplete = snapshot.incompleteCaseDetailIds.includes(caseId);

  const activeRunIdSet = new Set<string>(
    snapshot.runs.filter((r) => !isTerminalRunStatus(r.status)).map((r) => r.runId),
  );
  if (full) {
    for (const r of full.runs) {
      if (!isTerminalRunStatus(r.status)) activeRunIdSet.add(r.runId);
    }
  }
  const caseRunIdSet = new Set(full ? full.runs.map((r) => r.runId) : []);
  const unknownRuns = full ? full.runs.filter((r) => r.status === 'unknown' && !r.releasedAt) : [];
  const unknownRunIdSet = new Set(unknownRuns.map((r) => r.runId));
  const unresolvedIdSet = new Set(unresolvedIds);
  const extraUnresolvedIds = unresolvedIds.filter((id) => !unknownRunIdSet.has(id));
  const legacyWriterWorkspaces = full
    ? full.workspaces.filter((w) => {
        const wid = typeof w.writerRunId === 'string' ? w.writerRunId.trim() : '';
        if (wid.length === 0 || activeRunIdSet.has(wid)) return false;
        return caseRunIdSet.has(wid) || unresolvedIdSet.has(wid) || w.ownerCaseId === compact.caseId;
      })
    : [];
  const showOccupancy =
    unknownRuns.length > 0 || extraUnresolvedIds.length > 0 || legacyWriterWorkspaces.length > 0;

  const askHumanQuestion =
    full && !postsIncomplete ? extractLatestVisibleAskHumanQuestion(full.posts, compact, full.runs) : null;

  const tabs: readonly { readonly id: BoardCaseTab; readonly label: string; readonly count: number | null }[] = [
    { id: 'overview', label: '概览', count: null },
    { id: 'timeline', label: '时间线', count: full ? full.posts.length : null },
    { id: 'runs', label: '运行', count: full ? full.runs.length : null },
    { id: 'workspace', label: '工作区', count: full ? full.workspaces.length : null },
  ];

  return (
    <div
      className="ov-case-detail"
      data-detail-case-id={compact.caseId}
      data-case-state={compact.state}
      data-exit-class={exitDisplay?.exitClass}
    >
      {drillBar}

      <div className="ov-detail-sticky">
        <div className="ov-detail-top">
          <div className="ov-detail-title-group">
            <div className="ov-detail-title-line">
              <h3>{compact.title || compact.caseId}</h3>
              <span className="ov-badge">{formatCaseTemplateLabel(compact.template)}</span>
              {exitDisplay ? (
                <span
                  className={`ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`}
                  data-exit-class={exitDisplay.exitClass}
                >
                  {exitDisplay.meta.badge}
                </span>
              ) : null}
              {compact.blindReviewPending ? (
                <span className="ov-badge ov-badge-blind">🔒 盲审保护</span>
              ) : null}
            </div>
            <span className="ov-subtle ov-mono">
              {compact.caseId} · rev={compact.revision} · segment={compact.segment} · {compact.projectId}
            </span>
          </div>

          <div className="ov-detail-actions">
            <button
              type="button"
              className="ov-btn"
              data-action="detail-open-scene-case"
              data-case-id={compact.caseId}
              onClick={() => void controller.openScene({ caseId: compact.caseId })}
            >
              打开现场
            </button>
            {compact.state !== 'closed' ? (
              <button
                type="button"
                className="ov-btn ov-btn-danger"
                data-action="detail-stop-case"
                data-case-id={compact.caseId}
                onClick={() => void controller.stopCase(compact.caseId)}
              >
                停止协作
              </button>
            ) : null}
          </div>
        </div>

        <div className="ov-tabbar" role="tablist" aria-label="协作详情视图">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={snapshot.activeCaseTab === tab.id}
              data-case-tab={tab.id}
              className={`ov-tab-item${snapshot.activeCaseTab === tab.id ? ' is-active' : ''}`}
              onClick={() => controller.setCaseTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.count !== null ? <span className="ov-tab-count">{tab.count}</span> : null}
            </button>
          ))}
        </div>
      </div>

      <div className="ov-detail-body">
        {compact.state === 'waiting' && exitDisplay ? (
          <section
            className={`ov-case-waiting ov-tone-${exitDisplay.meta.tone}`}
            data-exit-class={exitDisplay.exitClass}
          >
            <h4>{exitDisplay.meta.waitingPanelTitle}</h4>
            <p className="ov-waiting-reason">原因：{exitDisplay.reason}</p>
            {full && postsIncomplete ? (
              <p className="ov-waiting-incomplete" data-posts-incomplete="true">
                协作时间线续页未完整加载至末页，暂不展示可能已过期的历史提问，请刷新重试。
              </p>
            ) : askHumanQuestion ? (
              <div className="ov-ask-box" data-ask-human-question="true">
                <strong>待人工回复的问题：</strong>
                <SafeMarkdown source={askHumanQuestion} />
              </div>
            ) : null}
            {suggested.length > 0 ? (
              <div className="ov-suggested-actions">
                <span className="ov-muted">主对话建议动作：</span>
                {suggested.map((act) => (
                  <span key={act.action} className="ov-badge ov-suggested-badge" data-suggested-action={act.action}>
                    {act.label}
                  </span>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {showOccupancy ? (
          <section className="ov-case-occupancy" data-occupancy-section="true">
            <h4>⚠ 未停稳 / 写锁占位核查</h4>
            <p className="ov-occupancy-hint">
              以下运行或工作区仍存在写锁/未知占位。确认对应进程已彻底停稳后，请在主对话显式执行 release 释放占用（看板绝不自动清除）。
            </p>
            <ul className="ov-occupancy-list">
              {unknownRuns.map((run) => (
                <li key={`u-${run.runId}`} data-occupancy-run-id={run.runId}>
                  未释放 unknown Run：{run.runId}（成员 {run.memberId}）— 请在主对话执行 release
                </li>
              ))}
              {extraUnresolvedIds.map((id) => (
                <li key={`e-${id}`} data-occupancy-run-id={id}>
                  未停稳占位 Run：{id} — 请在主对话执行 release 后再恢复
                </li>
              ))}
              {legacyWriterWorkspaces.map((ws) => (
                <li key={`w-${ws.id}`} data-occupancy-writer-run-id={ws.writerRunId ?? ''}>
                  遗留工作区写锁（{ws.id}）：writerRunId={ws.writerRunId} — 确认停稳后请在主对话 release
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {compact.blockingBlind.blocked ? (
          <div className="ov-blind-shield" data-blind-blocking="true">
            🔒 {BLIND_MASK_NOTICE}（当前盲审态：{compact.blockingBlind.state ?? 'pending'}）
          </div>
        ) : null}

        {snapshot.activeCaseTab === 'overview' ? (
          <>
            <section className="ov-section">
              <h4>协作概要</h4>
              <dl className="ov-kv">
                <dt>模板 / 状态</dt>
                <dd>{formatCaseTemplateLabel(compact.template)} / {compact.state}</dd>
                <dt>版本 / 段号</dt>
                <dd className="ov-mono">rev={compact.revision} · segment={compact.segment} · 剩余预算={compact.remainingRuns}</dd>
                <dt>项目根目录</dt>
                <dd className="ov-mono">{compact.projectRoot}</dd>
                <dt>{compact.state === 'closed' ? '结案时间' : '更新时间'}</dt>
                <dd><LiveTime iso={compact.closedAt ?? compact.updatedAt} /></dd>
              </dl>
            </section>

            {full?.brief ? (
              <section className="ov-section">
                <h4>委托简报（brief）</h4>
                <SafeMarkdown source={full.brief} />
              </section>
            ) : null}

            {full && full.members.length > 0 ? (
              <section className="ov-section">
                <h4>协作席位（{full.members.length}）</h4>
                <div className="ov-seat-grid">
                  {full.members.map((m, idx) => {
                    const id = String(m['id'] ?? `seat-${idx + 1}`);
                    return (
                      <div key={id} className="ov-seat-card">
                        <strong>{id}</strong>
                        <span className="ov-subtle ov-mono">
                          {String(m['role'] ?? 'member')} · {String(m['adapter'] ?? '默认')} ({String(m['access'] ?? 'read')})
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </>
        ) : null}

        {snapshot.activeCaseTab === 'timeline' ? (
          <section className="ov-section">
            <h4>协作时间线（{full ? full.posts.length : 0}）</h4>
            {!full || full.posts.length === 0 ? (
              <p className="ov-muted">暂无时间线记录。</p>
            ) : (
              <ol className="ov-case-post-list">
                {full.posts.map((post) => {
                  const blind = isPostBlindHidden(
                    post, compact, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds,
                  );
                  const bodyText = blind ? '' : readPostBodyText(post.payload);
                  return (
                    <li
                      key={post.id}
                      className={`ov-post-item${blind ? ' is-blind-hidden' : ''}`}
                      data-post-id={String(post.id)}
                      data-post-kind={post.kind}
                      data-blind-hidden={String(blind)}
                    >
                      <div className="ov-post-head">
                        <span className="ov-post-meta">
                          #{post.id} · seg {post.segment} · {post.kind} · {post.fromMember ?? 'system'}
                        </span>
                        <div className="ov-chips">
                          {post.sourceRunId ? (
                            <button
                              type="button"
                              className="ov-link-btn"
                              onClick={() => void controller.selectRun(post.sourceRunId!, { fromCaseId: compact.caseId })}
                            >
                              {post.sourceRunId}
                            </button>
                          ) : null}
                          <LiveTime iso={post.createdAt} className="ov-post-meta" />
                        </div>
                      </div>
                      {blind ? (
                        <p className="ov-blind-notice">{BLIND_MASK_NOTICE}</p>
                      ) : bodyText.length > 0 ? (
                        <SafeMarkdown source={bodyText} />
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        ) : null}

        {snapshot.activeCaseTab === 'runs' ? (
          <section className="ov-section">
            <h4>关联运行（{full ? full.runs.length : 0}）</h4>
            {!full || full.runs.length === 0 ? (
              <p className="ov-muted">暂无关联运行记录。</p>
            ) : (
              <div className="ov-card-list">
                {full.runs.map((r) => {
                  const blind =
                    blindSets.hiddenRunIds.has(r.runId) ||
                    isRunBlindHidden(r, compact, blindSets.unpublishedSolicitIds);
                  return (
                    <button
                      key={r.runId}
                      type="button"
                      className="ov-env-card ov-run-link-card"
                      data-embedded-run-id={r.runId}
                      data-blind-hidden={String(blind)}
                      data-action="select-embedded-run"
                      data-run-id={r.runId}
                      onClick={() => void controller.selectRun(r.runId, { fromCaseId: compact.caseId })}
                    >
                      <div className="ov-env-card-top">
                        <strong className="ov-mono">{r.runId} · {r.memberId}</strong>
                        <div className="ov-chips">
                          <span className="ov-badge">{formatRunStatusLabel(r.status)}</span>
                          {blind ? <span className="ov-badge ov-badge-blind">🔒 盲审屏蔽</span> : null}
                        </div>
                      </div>
                      <span className="ov-subtle ov-mono">
                        {r.adapter}{r.purpose ? ` · ${r.purpose}/${r.access ?? 'read'}` : ''}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {snapshot.activeCaseTab === 'workspace' ? (
          <section className="ov-section">
            <h4>关联工作区（{full ? full.workspaces.length : 0}）</h4>
            <dl className="ov-kv">
              <dt>项目 ID</dt>
              <dd className="ov-mono">{compact.projectId}</dd>
              <dt>项目根目录</dt>
              <dd className="ov-mono">{compact.projectRoot}</dd>
            </dl>
            {!full || full.workspaces.length === 0 ? (
              <p className="ov-muted">暂无绑定工作区记录。</p>
            ) : (
              <div className="ov-env-grid">
                {full.workspaces.map((ws) => (
                  <div key={ws.id} className="ov-env-card">
                    <div className="ov-env-card-top">
                      <span className="ov-badge ov-tone-info">{ws.kind}</span>
                      {ws.writerRunId ? (
                        <span className={`ov-badge ${unresolvedIdSet.has(ws.writerRunId) ? 'ov-tone-red' : 'ov-tone-amber'}`}>
                          写锁: {ws.writerRunId}
                        </span>
                      ) : (
                        <span className="ov-badge ov-tone-green">空闲</span>
                      )}
                    </div>
                    <div className="ov-mono ov-workspace-root">{ws.checkoutRoot}</div>
                    <div className="ov-subtle ov-mono">base: {ws.baseCommit ?? '—'}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}
