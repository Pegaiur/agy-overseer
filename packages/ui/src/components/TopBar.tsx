// packages/ui/src/components/TopBar.tsx — 顶部紧凑 KPI 状态脉冲条、双排筛选控制栏与告警/反馈横幅（零死按钮）

import { CANONICAL_DRIVER_IDS, OVERSEER_VERSION } from '@ovsr/protocol/ui';
import type { BoardController } from '../controller.ts';
import { isActiveRun, resolveUnresolvedRunIds } from '../formatters.ts';
import type { BoardViewSnapshot } from '../state-store.ts';

export interface TopBarProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

const DEFAULT_ADAPTERS = CANONICAL_DRIVER_IDS;

const STATUS_OPTIONS = [
  ['', '全部状态'],
  ['running', '运行中'],
  ['waiting', '待决策'],
  ['completed', '已完成'],
  ['closed', '已结案'],
  ['failed', '已失败'],
  ['unknown', '未停稳'],
] as const;

function countLoadedUnresolved(snapshot: BoardViewSnapshot): number {
  const ids = new Set<string>();
  for (const run of snapshot.runs) {
    if (run.status === 'unknown' && !run.releasedAt) {
      ids.add(run.runId);
    }
  }
  for (const c of snapshot.cases) {
    for (const id of resolveUnresolvedRunIds(c)) {
      ids.add(id);
    }
  }
  return ids.size;
}

export function TopBar({ snapshot, controller }: TopBarProps) {
  const activeRunCount =
    snapshot.activeRunCount ?? snapshot.runs.filter((r) => isActiveRun(r)).length;
  const activeCaseCount =
    snapshot.activeCaseCount ?? snapshot.cases.filter((c) => c.state === 'running').length;
  const waitingCaseCount =
    snapshot.waitingCaseCount ?? snapshot.cases.filter((c) => c.state === 'waiting').length;
  const unresolvedUnknownCount =
    snapshot.unresolvedUnknownCount ?? countLoadedUnresolved(snapshot);

  const totalWorkers = snapshot.workers.length;
  const availableWorkers = snapshot.workers.filter(
    (w) => w['available'] !== false && w['enabled'] !== false,
  ).length;
  const hasWorkerAlert =
    snapshot.workerWarnings.length > 0 ||
    (totalWorkers > 0 && availableWorkers < totalWorkers) ||
    (snapshot.workersStatus !== null && snapshot.workersStatus !== 'ok');

  const activeWriteLockCount = snapshot.workspaces.filter(
    (w) => typeof w.writerRunId === 'string' && w.writerRunId.trim().length > 0,
  ).length;

  const adapterOptions = Array.from(
    new Set([
      ...DEFAULT_ADAPTERS,
      ...snapshot.workers
        .map((w) => (typeof w['adapter'] === 'string' ? w['adapter'].trim() : ''))
        .filter((a) => a.length > 0),
    ]),
  );

  const convDisabled = snapshot.hasConversationContext === false;
  const hasAnyFilter =
    snapshot.unknownLoadedOnly ||
    snapshot.filters.projectId.length > 0 ||
    snapshot.filters.adapter.length > 0 ||
    snapshot.filters.status.length > 0 ||
    snapshot.filters.scope === 'conversation';

  const handleClearFilters = (): void => {
    if (snapshot.unknownLoadedOnly) {
      controller.toggleUnknownLoadedOnly(false);
    }
    void controller.updateFilters({
      scope: 'all',
      projectId: '',
      adapter: '',
      status: '',
    });
  };

  return (
    <>
      <header className="ov-topbar">
        <div className="ov-topbar-row">
          <div className="ov-brand-cluster">
            <h1 className="ov-title">AGY Overseer</h1>
            <span className="ov-version">v{OVERSEER_VERSION}</span>
            <div className="ov-kpi-strip" aria-label="全局状态脉冲">
              <button
                type="button"
                className={`ov-kpi-pill${snapshot.filters.status === 'running' && !snapshot.unknownLoadedOnly ? ' is-active' : ''}`}
                data-kpi="active-runs"
                onClick={() => {
                  controller.toggleUnknownLoadedOnly(false);
                  void controller.updateFilters({
                    status: snapshot.filters.status === 'running' ? '' : 'running',
                  });
                }}
              >
                {activeRunCount > 0 ? <span className="ov-pulse-dot" aria-hidden="true" /> : null}
                <span>运行中 {activeRunCount}</span>
              </button>

              <span className="ov-kpi-pill ov-kpi-static" data-kpi="active-cases">
                进行中协作 {activeCaseCount}
              </span>

              <button
                type="button"
                className={`ov-kpi-pill kpi-waiting${snapshot.filters.status === 'waiting' && !snapshot.unknownLoadedOnly ? ' is-active' : ''}`}
                data-kpi="waiting-cases"
                onClick={() => {
                  controller.toggleUnknownLoadedOnly(false);
                  void controller.updateFilters({
                    status: snapshot.filters.status === 'waiting' ? '' : 'waiting',
                  });
                }}
              >
                待处理 {waitingCaseCount}
              </button>

              {unresolvedUnknownCount > 0 || snapshot.unknownLoadedOnly ? (
                <button
                  type="button"
                  className={`ov-kpi-pill kpi-unknown${snapshot.unknownLoadedOnly ? ' is-active' : ''}`}
                  data-kpi="unresolved-unknown"
                  data-action="toggle-unknown-loaded"
                  aria-pressed={snapshot.unknownLoadedOnly}
                  title="仅在当前已加载范围定位未停稳占位，绝不遍历历史分页"
                  onClick={() => controller.toggleUnknownLoadedOnly()}
                >
                  ⚠ 未停稳 {unresolvedUnknownCount}（已加载范围）
                </button>
              ) : null}
            </div>
          </div>

          <div className="ov-tool-cluster">
            <button
              type="button"
              className={`ov-btn${snapshot.activeDrawer === 'workers' ? ' is-active' : ''}`}
              data-action="toggle-drawer-workers"
              aria-expanded={snapshot.activeDrawer === 'workers'}
              onClick={() => controller.setActiveDrawer('workers')}
            >
              <span
                className={`ov-status-dot ${hasWorkerAlert ? 'dot-err' : totalWorkers > 0 ? 'dot-ok' : 'dot-muted'}`}
                aria-hidden="true"
              />
              <span>
                Workers{totalWorkers > 0 ? ` ${availableWorkers}/${totalWorkers}` : ''}
              </span>
              {snapshot.activeWorkers.length > 0 ? (
                <span
                  className="ov-badge ov-tone-info"
                  data-active-workers-count={String(snapshot.activeWorkers.length)}
                  title={
                    snapshot.activeWorkers.length >= 50
                      ? '运行期持久 Worker 实例已达单次展示上限（最近 50 项）'
                      : undefined
                  }
                >
                  持久 {snapshot.activeWorkers.length >= 50 ? '50+' : snapshot.activeWorkers.length}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              className={`ov-btn${snapshot.activeDrawer === 'workspaces' ? ' is-active' : ''}`}
              data-action="toggle-drawer-workspaces"
              aria-expanded={snapshot.activeDrawer === 'workspaces'}
              onClick={() => controller.setActiveDrawer('workspaces')}
            >
              <span>Workspaces {snapshot.workspaces.length}</span>
              {activeWriteLockCount > 0 ? (
                <span className="ov-badge ov-tone-amber">锁 {activeWriteLockCount}</span>
              ) : null}
            </button>

            <button
              type="button"
              className="ov-btn ov-btn-ghost"
              data-action="refresh"
              disabled={snapshot.loading}
              onClick={() => void controller.refreshList()}
            >
              {snapshot.loading ? '刷新中…' : '↻ 刷新'}
            </button>
          </div>
        </div>

        <div className="ov-topbar-row">
          <div className="ov-tool-cluster">
            <div className="ov-seg" role="group" aria-label="会话范围">
              <button
                type="button"
                className={`ov-seg-btn${snapshot.filters.scope === 'all' ? ' is-active' : ''}`}
                data-filter-scope="all"
                aria-pressed={snapshot.filters.scope === 'all'}
                onClick={() => void controller.updateFilters({ scope: 'all' })}
              >
                全部对话
              </button>
              <button
                type="button"
                className={`ov-seg-btn${snapshot.filters.scope === 'conversation' ? ' is-active' : ''}`}
                data-filter-scope="conversation"
                aria-pressed={snapshot.filters.scope === 'conversation'}
                disabled={convDisabled}
                title={
                  convDisabled
                    ? '当前视图未绑定会话上下文（hasConversationContext=false）'
                    : '仅显示当前对话发起的协作与运行'
                }
                onClick={() => void controller.updateFilters({ scope: 'conversation' })}
              >
                当前对话
              </button>
            </div>

            <div className="ov-seg" role="group" aria-label="列表视图">
              {(
                [
                  ['mixed', '混合'],
                  ['cases', '协作'],
                  ['runs', '运行'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`ov-seg-btn${snapshot.filters.viewMode === mode ? ' is-active' : ''}`}
                  data-view-mode={mode}
                  aria-pressed={snapshot.filters.viewMode === mode}
                  onClick={() => void controller.updateFilters({ viewMode: mode })}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              className="ov-select"
              aria-label="项目筛选"
              data-filter="projectId"
              value={snapshot.filters.projectId}
              onChange={(e) => void controller.updateFilters({ projectId: e.target.value })}
            >
              <option value="">全部项目（已加载）</option>
              {snapshot.projectOptions.map((opt) => (
                <option key={opt.projectId} value={opt.projectId}>
                  {opt.projectId}
                </option>
              ))}
            </select>

            <select
              className="ov-select"
              aria-label="驱动筛选"
              data-filter="adapter"
              value={snapshot.filters.adapter}
              onChange={(e) => void controller.updateFilters({ adapter: e.target.value })}
            >
              <option value="">全部驱动</option>
              {adapterOptions.map((adapter) => (
                <option key={adapter} value={adapter}>
                  {adapter}
                </option>
              ))}
            </select>

            <select
              className="ov-select"
              aria-label="状态筛选"
              data-filter="status"
              value={snapshot.filters.status}
              onChange={(e) => void controller.updateFilters({ status: e.target.value })}
            >
              {STATUS_OPTIONS.map(([value, label]) => (
                <option key={value || 'all'} value={value}>
                  {label}
                </option>
              ))}
            </select>

            {hasAnyFilter ? (
              <button
                type="button"
                className="ov-btn ov-btn-ghost"
                data-action="clear-filters"
                onClick={handleClearFilters}
              >
                清除筛选
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {snapshot.canUpdateModelContext && snapshot.attachedContext ? (
        <div className="ov-context-capsule-bar" data-attached-context="true" role="status">
          <div className="ov-context-capsule-info">
            <span className="ov-badge ov-tone-info">
              📎 已挂载上下文：{snapshot.attachedContext.label}
            </span>
            {snapshot.attachedContext.description ? (
              <span className="ov-subtle">{snapshot.attachedContext.description}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ov-btn ov-btn-ghost"
            data-action="clear-model-context"
            onClick={() => void controller.clearModelContext()}
          >
            清除上下文
          </button>
        </div>
      ) : null}

      {snapshot.errorBanner || snapshot.statusBanner || snapshot.workerWarnings.length > 0 ? (
        <div className="ov-banners">
          {snapshot.errorBanner ? (
            <div className="ov-banner ov-banner-error" role="alert">
              <span>{snapshot.errorBanner}</span>
              <button
                type="button"
                className="ov-link-btn"
                onClick={() => controller.dismissBanner('error')}
              >
                关闭
              </button>
            </div>
          ) : null}
          {snapshot.statusBanner ? (
            <div className="ov-banner ov-banner-info" role="status">
              <span>{snapshot.statusBanner}</span>
              <button
                type="button"
                className="ov-link-btn"
                onClick={() => controller.dismissBanner('status')}
              >
                关闭
              </button>
            </div>
          ) : null}
          {snapshot.workerWarnings.length > 0 ? (
            <div className="ov-banner ov-banner-warn" role="status">
              <span>Worker 配置提示：{snapshot.workerWarnings.join('；')}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
