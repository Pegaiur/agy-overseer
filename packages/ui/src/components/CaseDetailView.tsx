// packages/ui/src/components/CaseDetailView.tsx — Case 详情（4 语义 Tab、席位角色卡、时间线、占位红框与上下文联动）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardSuggestedAction,
} from '@ovsr/protocol/ui';
import { extractLatestVisibleAskHuman } from '../blind-visibility.ts';
import type { BoardController } from '../controller.ts';
import {
  canStopCase,
  extractSuggestedActions,
  formatCasePolicyBadge,
  formatRunStatusLabel,
  formatWorkerRuntimeStateLabel,
  formatWorkerUnleasedLabel,
  isPersistentWorkerCase,
  resolveCaseExitDisplay,
  resolveCaseOccupancySummary,
  resolveUnresolvedRunIds,
  resolveWorkerRuntimeTone,
} from '../formatters.ts';
import {
  formatCaseExitSummary,
  formatCaseStateLabel,
} from '../reason-labels.ts';
import {
  buildAskHumanContextDraft,
  buildCaseActionContextDraft,
  type HostContextBuildResult,
} from '../host-context.ts';
import { deriveCaseDeliverySummary } from '../review-basis-delivery.ts';
import { compareCaseAuthority, type BoardCaseTab, type BoardViewSnapshot } from '../state-store.ts';
import { CaseSeatCards } from './CaseSeatCards.tsx';
import { CaseTemplateVisuals } from './CaseTemplateVisuals.tsx';
import { CaseTimeline } from './CaseTimeline.tsx';
import { LiveTime, copyPlainText } from './live-clock.tsx';
import { CaseDeliverySummarySection } from './ReviewBasisSection.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

export interface CaseDetailViewProps {
  readonly caseId: string;
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

export function CaseDetailView({ caseId, snapshot, controller }: CaseDetailViewProps) {
  const full: BoardCaseDetailProjection | null = snapshot.caseDetails[caseId] ?? null;
  const listCase: BoardCompactCaseProjection | null =
    snapshot.cases.find((c) => c.caseId === caseId) ?? null;
  const compact: BoardCompactCaseProjection | null =
    listCase && full ? (compareCaseAuthority(listCase, full) > 0 ? listCase : full) : (full ?? listCase);

  if (!compact) {
    return (
      <div className="ov-case-detail" data-detail-case-id={caseId}>
        <div className="ov-detail-body">
          <div className="ov-detail-empty">
            {snapshot.detailError ? '协作详情加载失败，请关闭浮层或重试。' : '协作详情加载中…'}
            {snapshot.detailError ? (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="ov-btn"
                  onClick={() => void controller.selectCase(caseId)}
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

  const isPersistentWorker = isPersistentWorkerCase(compact);
  const workerMeta = isPersistentWorker ? compact.workerMeta! : null;
  const isLegacyV5 = compact.entityKind === 'legacy_v5';
  const exitDisplay = resolveCaseExitDisplay(compact);
  const exitSummary = formatCaseExitSummary(compact);
  const unresolvedIds = resolveUnresolvedRunIds(compact);
  const suggested = extractSuggestedActions(compact);
  const postsIncomplete = snapshot.incompleteCaseDetailIds.includes(caseId);
  const detailStale =
    snapshot.staleCaseDetailIds.includes(caseId) ||
    (full !== null &&
      listCase !== null &&
      (compareCaseAuthority(listCase, full) > 0 ||
        listCase.revision !== full.revision ||
        listCase.segment !== full.segment));

  const unresolvedIdSet = new Set(unresolvedIds);
  const occupancy = resolveCaseOccupancySummary({
    caseId: compact.caseId,
    unresolvedRunIds: unresolvedIds,
    caseRuns: full ? full.runs : [],
    caseWorkspaces: full ? full.workspaces : [],
    globalRuns: snapshot.runs,
  });
  const {
    unknownRuns,
    extraUnresolvedIds,
    legacyWriterWorkspaces,
    hasOccupancy: showOccupancy,
  } = occupancy;

  const askHumanInfo =
    full && !postsIncomplete && !detailStale
      ? extractLatestVisibleAskHuman(full.posts, compact)
      : null;
  const deliverySummary = deriveCaseDeliverySummary({
    compact,
    full,
    postsIncomplete,
    detailStale,
    runDetails: snapshot.runDetails,
    runs: snapshot.runs,
  });

  const deliverContextDraft = (built: HostContextBuildResult): void => {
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
          ? `已复制自然语言参考：${built.draft.label}`
          : `自然语言参考已就绪（${built.draft.label}），当前环境不支持自动写入剪贴板。`,
      );
    });
  };

  const handleSuggestedAction = (action: BoardSuggestedAction): void => {
    deliverContextDraft(
      buildCaseActionContextDraft({
        caseItem: compact,
        action,
        caseDetail: full,
        globalRuns: snapshot.runs,
      }),
    );
  };

  const handleAskHumanOption = (postId?: number, optionLabel?: string): void => {
    if (!full) return;
    deliverContextDraft(
      buildAskHumanContextDraft({
        caseItem: compact,
        caseDetail: full,
        postsIncomplete,
        detailStale,
        postId,
        selectedOption: optionLabel,
      }),
    );
  };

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
      <div className="ov-detail-head">
        <div className="ov-detail-top">
          <div className="ov-detail-title-group">
            <div className="ov-detail-title-line">
              <h3>{compact.title || compact.caseId}</h3>
              <span className="ov-badge">{formatCasePolicyBadge(compact)}</span>
              {isLegacyV5 ? (
                <span className="ov-badge ov-tone-neutral" data-legacy-v5="true">
                  V5 历史
                </span>
              ) : null}
              {workerMeta ? (
                <span
                  className={`ov-badge ${resolveWorkerRuntimeTone(workerMeta.runtimeState)}`}
                  data-worker-state-badge={workerMeta.runtimeState}
                >
                  {formatWorkerRuntimeStateLabel(workerMeta.runtimeState)}
                </span>
              ) : null}
              {workerMeta?.leasedCaseId ? (
                <button
                  type="button"
                  className="ov-chip ov-tone-amber ov-link-btn"
                  data-action="jump-leased-room"
                  data-case-id={workerMeta.leasedCaseId}
                  onClick={() => void controller.selectCase(workerMeta.leasedCaseId!)}
                >
                  借入房间 {workerMeta.leasedCaseId}
                  {workerMeta.leasedMemberId ? ` · ${workerMeta.leasedMemberId}` : ''}
                </button>
              ) : null}
              {exitDisplay ? (
                <span
                  className={`ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`}
                  data-exit-class={exitDisplay.exitClass}
                >
                  {exitDisplay.meta.badge}
                </span>
              ) : null}
            </div>
            <span className="ov-subtle ov-mono">
              {compact.caseId} · rev={compact.revision} · segment={compact.segment} · {compact.projectId}
            </span>
          </div>

          <div className="ov-detail-actions">
            {showOccupancy ? (
              <button
                type="button"
                className="ov-btn"
                data-action={snapshot.canUpdateModelContext ? 'attach-release-checklist' : 'copy-release-checklist'}
                onClick={() => handleSuggestedAction('release')}
              >
                {snapshot.canUpdateModelContext ? '挂载停稳核查清单' : '复制停稳核查清单'}
              </button>
            ) : null}
            <button
              type="button"
              className="ov-btn"
              data-action="detail-open-scene-case"
              data-case-id={compact.caseId}
              onClick={() => void controller.openScene({ caseId: compact.caseId })}
            >
              打开现场
            </button>
            {canStopCase(compact) ? (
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

      <div className="ov-detail-body">
        {compact.state === 'waiting' && exitDisplay ? (
          <section
            className={`ov-case-waiting ov-tone-${exitDisplay.meta.tone}`}
            data-exit-class={exitDisplay.exitClass}
          >
            <h4>{exitDisplay.meta.waitingPanelTitle}</h4>
            <p className="ov-waiting-reason" title={exitSummary?.rawTitle ?? exitDisplay.reason}>
              原因：{exitSummary?.text ?? exitDisplay.reason}
            </p>
            {full && (postsIncomplete || detailStale) ? (
              <p
                className="ov-waiting-incomplete"
                data-posts-incomplete={postsIncomplete ? 'true' : undefined}
                data-detail-stale={detailStale ? 'true' : undefined}
              >
                {postsIncomplete
                  ? '协作时间线续页未完整加载至末页，暂不展示可能已过期的历史提问，请刷新重试。'
                  : '协作状态已更新，详情尚未同步至最新版本，暂不展示可能已过期的历史提问与选项，请刷新重试。'}
              </p>
            ) : askHumanInfo ? (
              <div className="ov-ask-box" data-ask-human-question="true">
                <div className="ov-section-head">
                  <strong>待人工回复的问题：</strong>
                  <button
                    type="button"
                    className="ov-btn ov-btn-ghost"
                    data-action={snapshot.canUpdateModelContext ? 'attach-ask-human-draft' : 'copy-ask-human-draft'}
                    onClick={() => handleAskHumanOption(askHumanInfo.postId)}
                  >
                    {snapshot.canUpdateModelContext ? '挂载回复草稿' : '复制回复草稿'}
                  </button>
                </div>
                <SafeMarkdown source={askHumanInfo.question} />
                {askHumanInfo.options.length > 0 ? (
                  <div className="ov-ask-options" data-waiting-ask-options="true">
                    <span className="ov-subtle">
                      候选方案（只读草稿，点击{snapshot.canUpdateModelContext ? '预览挂载' : '复制纯文本'}）：
                    </span>
                    <div className="ov-ask-option-list">
                      {askHumanInfo.options.map((opt) => (
                        <button
                          key={opt.label}
                          type="button"
                          className="ov-ask-option-btn"
                          data-waiting-ask-option={opt.label}
                          onClick={() => handleAskHumanOption(askHumanInfo.postId, opt.label)}
                        >
                          <strong>{opt.label}</strong>
                          {opt.description ? <span className="ov-subtle">{opt.description}</span> : null}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
            {suggested.length > 0 ? (
              <div className="ov-suggested-actions">
                <span className="ov-muted">
                  主对话建议动作（点击{snapshot.canUpdateModelContext ? '预览挂载上下文' : '复制自然语言提示'}）：
                </span>
                {suggested.map((act) => (
                  <button
                    key={act.action}
                    type="button"
                    className="ov-badge ov-suggested-btn"
                    data-suggested-action={act.action}
                    onClick={() => handleSuggestedAction(act.action)}
                  >
                    {act.label}
                  </button>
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

        {snapshot.activeCaseTab === 'overview' ? (
          <>
            <section className="ov-section">
              <h4>{isPersistentWorker ? '持久 Worker 概要' : '协作概要'}</h4>
              <dl className="ov-kv">
                <dt>{isPersistentWorker ? '类型 / 运行态' : '策略 / 状态'}</dt>
                <dd title={compact.state}>
                  {formatCasePolicyBadge(compact)} /{' '}
                  {workerMeta
                    ? formatWorkerRuntimeStateLabel(workerMeta.runtimeState)
                    : formatCaseStateLabel(compact.state)}
                </dd>
                {workerMeta ? (
                  <>
                    <dt>槽位 / 驱动</dt>
                    <dd className="ov-mono">
                      {workerMeta.profile ? `${workerMeta.profile} · ` : ''}
                      {workerMeta.adapter}
                    </dd>
                    <dt>房间租约</dt>
                    <dd className="ov-mono">
                      {workerMeta.leasedCaseId ? (
                        <button
                          type="button"
                          className="ov-link-btn"
                          data-action="jump-leased-room-kv"
                          onClick={() => void controller.selectCase(workerMeta.leasedCaseId!)}
                        >
                          借入房间 {workerMeta.leasedCaseId}
                          {workerMeta.leasedMemberId ? `（席位 ${workerMeta.leasedMemberId}）` : ''}
                        </button>
                      ) : (
                        `未借入房间（${formatWorkerUnleasedLabel(workerMeta.runtimeState)}）`
                      )}
                    </dd>
                  </>
                ) : null}
                <dt>版本 / 段号</dt>
                <dd className="ov-mono">
                  rev={compact.revision} · segment={compact.segment} ·{' '}
                  {isPersistentWorker ? '持久（无预算池上限）' : `剩余预算=${compact.remainingRuns}`}
                </dd>
                <dt>项目根目录</dt>
                <dd className="ov-mono">{compact.projectRoot}</dd>
                <dt>{compact.state === 'closed' ? (isPersistentWorker ? '退役时间' : '结案时间') : '更新时间'}</dt>
                <dd><LiveTime iso={compact.closedAt ?? compact.updatedAt} /></dd>
              </dl>
            </section>

            <CaseTemplateVisuals compact={compact} full={full} />

            {deliverySummary ? (
              <CaseDeliverySummarySection
                summary={deliverySummary}
                onSelectRun={(runId) => void controller.selectRun(runId, { fromCaseId: compact.caseId })}
              />
            ) : null}

            {full?.brief ? (
              <section className="ov-section">
                <h4>委托简报（brief）</h4>
                <SafeMarkdown source={full.brief} />
              </section>
            ) : null}

            {full ? (
              <CaseSeatCards
                full={full}
                onSelectWorker={(workerId) => void controller.selectCase(workerId)}
              />
            ) : null}
          </>
        ) : null}

        {snapshot.activeCaseTab === 'timeline' ? (
          full ? (
            <CaseTimeline
              caseItem={full}
              postsIncomplete={postsIncomplete}
              detailStale={detailStale}
              canUpdateModelContext={snapshot.canUpdateModelContext}
              onSelectRun={(runId) => void controller.selectRun(runId, { fromCaseId: compact.caseId })}
              onSelectAskOption={(postId, optionLabel) => handleAskHumanOption(postId, optionLabel)}
            />
          ) : (
            <section className="ov-section">
              <h4>协作时间线（0）</h4>
              <p className="ov-muted">暂无时间线记录。</p>
            </section>
          )
        ) : null}

        {snapshot.activeCaseTab === 'runs' ? (
          <section className="ov-section">
            <h4>关联运行（{full ? full.runs.length : 0}）</h4>
            {!full || full.runs.length === 0 ? (
              <p className="ov-muted">暂无关联运行记录。</p>
            ) : (
              <div className="ov-card-list">
                {full.runs.map((r) => (
                  <button
                    key={r.runId}
                    type="button"
                    className="ov-env-card ov-run-link-card"
                    data-embedded-run-id={r.runId}
                    data-action="select-embedded-run"
                    data-run-id={r.runId}
                    onClick={() => void controller.selectRun(r.runId, { fromCaseId: compact.caseId })}
                  >
                    <div className="ov-env-card-top">
                      <strong className="ov-mono">{r.runId} · {r.memberId}</strong>
                      <div className="ov-chips">
                        <span className="ov-badge">{formatRunStatusLabel(r.status)}</span>
                      </div>
                    </div>
                    <span className="ov-subtle ov-mono">
                      {r.adapter}{r.purpose ? ` · ${r.purpose}/${r.access ?? 'read'}` : ''}
                    </span>
                  </button>
                ))}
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
