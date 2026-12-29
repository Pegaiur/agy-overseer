// packages/ui/src/components/CatalogDrawers.tsx — Workers 目录与 Workspaces/Worktrees 写锁互斥折叠抽屉

import type { BoardController } from '../controller.ts';
import {
  formatWorkerRuntimeStateLabel,
  formatWorkerUnleasedLabel,
  resolveUnresolvedRunIds,
  resolveWorkerRuntimeTone,
  workspaceMatchesProjectPath,
} from '../formatters.ts';
import type { BoardViewSnapshot } from '../state-store.ts';

export interface CatalogDrawersProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

function readWorkerBool(
  worker: Readonly<Record<string, unknown>>,
  key: string,
  fallback = false,
): boolean {
  if (typeof worker[key] === 'boolean') return worker[key] as boolean;
  const caps =
    worker['capabilities'] && typeof worker['capabilities'] === 'object'
      ? (worker['capabilities'] as Record<string, unknown>)
      : null;
  if (caps && typeof caps[key] === 'boolean') return caps[key] as boolean;
  return fallback;
}

function readWorkerStr(worker: Readonly<Record<string, unknown>>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = worker[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

export function CatalogDrawers({ snapshot, controller }: CatalogDrawersProps) {
  if (snapshot.activeDrawer === 'none') {
    return null;
  }

  if (snapshot.activeDrawer === 'workers') {
    return (
      <section
        className="ov-env-drawer"
        aria-label="Workers 目录"
        data-drawer="workers"
      >
        <div className="ov-env-head">
          <div className="ov-chips">
            <h3>
              Workers 抽屉（运行期持久实例 {snapshot.activeWorkers.length} · 配置槽位{' '}
              {snapshot.workers.length}）
            </h3>
            {snapshot.workersStatus ? (
              <span
                className={`ov-badge ${snapshot.workersStatus === 'ok' ? 'ov-tone-green' : 'ov-tone-amber'}`}
              >
                status: {snapshot.workersStatus}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="ov-btn ov-btn-ghost"
            onClick={() => controller.setActiveDrawer('none')}
          >
            收起
          </button>
        </div>

        {snapshot.workerWarnings.length > 0 ? (
          <div className="ov-banner ov-banner-warn">
            <span>配置告警：{snapshot.workerWarnings.join('；')}</span>
          </div>
        ) : null}

        <div className="ov-drawer-subsection" data-workers-section="runtime-instances">
          <div className="ov-drawer-subhead">
            <strong>
              运行期持久 Worker 实例（
              {snapshot.activeWorkers.length >= 50
                ? '50+，展示最近 50 项'
                : snapshot.activeWorkers.length}
              ）
            </strong>
          </div>
          {snapshot.activeWorkers.length === 0 ? (
            <p className="ov-muted">当前暂无运行期持久 Worker 实例。</p>
          ) : (
            <div className="ov-env-grid">
              {snapshot.activeWorkers.map((inst) => (
                <div
                  key={inst.workerId}
                  className="ov-env-card"
                  data-active-worker-id={inst.workerId}
                  data-worker-runtime-state={inst.runtimeState}
                >
                  <div className="ov-env-card-top">
                    <strong>{inst.title || inst.workerId}</strong>
                    <span
                      className={`ov-badge ${resolveWorkerRuntimeTone(inst.runtimeState)}`}
                      data-worker-state-badge={inst.runtimeState}
                    >
                      {formatWorkerRuntimeStateLabel(inst.runtimeState)}
                    </span>
                  </div>
                  <div className="ov-mono ov-muted">
                    {inst.workerId} · {inst.profile ? `${inst.profile} / ` : ''}
                    {inst.adapter}
                  </div>
                  <div className="ov-chips">
                    <span className="ov-chip">{inst.projectId}</span>
                    {inst.leasedCaseId ? (
                      <span className="ov-chip ov-tone-amber" data-worker-lease={inst.leasedCaseId}>
                        借入房间 {inst.leasedCaseId}
                        {inst.leasedMemberId ? ` · ${inst.leasedMemberId}` : ''}
                      </span>
                    ) : (
                      <span
                        className="ov-chip"
                        data-worker-unleased={inst.runtimeState}
                      >
                        {formatWorkerUnleasedLabel(inst.runtimeState)}
                      </span>
                    )}
                  </div>
                  <div className="ov-chips">
                    <button
                      type="button"
                      className="ov-link-btn"
                      data-action="select-active-worker"
                      data-worker-id={inst.workerId}
                      onClick={() => {
                        controller.setActiveDrawer('none');
                        void controller.selectCase(inst.workerId);
                      }}
                    >
                      查看 Worker 详情
                    </button>
                    {inst.leasedCaseId ? (
                      <button
                        type="button"
                        className="ov-link-btn"
                        data-action="jump-worker-room"
                        data-case-id={inst.leasedCaseId}
                        onClick={() => {
                          controller.setActiveDrawer('none');
                          void controller.selectCase(inst.leasedCaseId!);
                        }}
                      >
                        前往借入房间
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="ov-drawer-subsection" data-workers-section="config-slots">
          <div className="ov-drawer-subhead">
            <strong>workers.json 配置槽位目录（{snapshot.workers.length}）</strong>
          </div>
          {snapshot.workers.length === 0 ? (
            <p className="ov-muted">当前快照暂未返回 Worker 配置槽位信息。</p>
          ) : (
            <div className="ov-env-grid">
              {snapshot.workers.map((worker, idx) => {
                const id = readWorkerStr(worker, ['id', 'workerId']) || `worker-${idx + 1}`;
                const label = readWorkerStr(worker, ['label', 'name']) || id;
                const adapter = readWorkerStr(worker, ['adapter', 'driver']) || '—';
                const model = readWorkerStr(worker, ['model']) || '默认';
                const effort = readWorkerStr(worker, ['reasoningEffort', 'effort']);
                const enabled = worker['enabled'] !== false;
                const available = enabled && worker['available'] !== false;
                const unavailableReason = readWorkerStr(worker, ['unavailableReason', 'reason']);
                const inlinePeer = readWorkerBool(worker, 'inlinePeer', false);
                const supportsWorktree = readWorkerBool(worker, 'supportsWorktree', false);
                const supportsImages = readWorkerBool(worker, 'supportsImages', false);

                return (
                  <div key={id} className="ov-env-card" data-worker-id={id}>
                    <div className="ov-env-card-top">
                      <strong>
                        {label}
                        {label !== id ? <span className="ov-subtle"> ({id})</span> : null}
                      </strong>
                      <span
                        className={`ov-badge ${
                          !enabled
                            ? 'ov-tone-neutral'
                            : available
                              ? 'ov-tone-green'
                              : 'ov-tone-red'
                        }`}
                      >
                        {!enabled ? '已禁用' : available ? '可用' : '不可用'}
                      </span>
                    </div>
                    <div className="ov-mono ov-muted">
                      {adapter} · {model}
                      {effort ? ` / ${effort}` : ''}
                    </div>
                    <div className="ov-chips">
                      {inlinePeer ? <span className="ov-chip">inlinePeer</span> : null}
                      {supportsWorktree ? <span className="ov-chip">worktree</span> : null}
                      {supportsImages ? <span className="ov-chip">images</span> : null}
                    </div>
                    {!available && unavailableReason ? (
                      <div className="ov-inline-error">{unavailableReason}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    );
  }

  // activeDrawer === 'workspaces'
  const selectedProjectId = snapshot.filters.projectId.trim();
  const selectedProjectOption = selectedProjectId
    ? snapshot.projectOptions.find((p) => p.projectId === selectedProjectId) ?? null
    : null;
  const selectedProjectPath = selectedProjectOption?.projectRoot ?? null;

  // 严格按 projectPath（匹配 checkoutRoot / repoKey）过滤；
  // 若已选中项目但尚未解析出 projectRoot（如仅加载了 Run），按该项目已加载 Run 引用的 workspaceId 匹配，严禁回退混入其他项目工作区
  const referencedWorkspaceIds =
    selectedProjectId.length > 0 && !selectedProjectPath
      ? new Set(
          snapshot.runs
            .filter(
              (r) =>
                r.projectId === selectedProjectId &&
                typeof r.workspaceId === 'string' &&
                r.workspaceId.trim().length > 0,
            )
            .map((r) => r.workspaceId!.trim()),
        )
      : null;

  const filteredWorkspaces =
    selectedProjectId.length === 0
      ? snapshot.workspaces
      : selectedProjectPath
        ? snapshot.workspaces.filter((ws) => workspaceMatchesProjectPath(ws, selectedProjectPath))
        : snapshot.workspaces.filter((ws) => referencedWorkspaceIds!.has(ws.id));

  const unresolvedProjectRoot = selectedProjectId.length > 0 && !selectedProjectPath;

  const unknownWriterIds = new Set<string>();
  for (const run of snapshot.runs) {
    if (run.status === 'unknown' && !run.releasedAt) {
      unknownWriterIds.add(run.runId);
    }
  }
  for (const c of snapshot.cases) {
    for (const id of resolveUnresolvedRunIds(c)) {
      unknownWriterIds.add(id);
    }
  }

  return (
    <section
      className="ov-env-drawer"
      aria-label="Workspaces 与写锁"
      data-drawer="workspaces"
    >
      <div className="ov-env-head">
        <div className="ov-chips">
          <h3>
            Workspaces / Worktrees 写锁总览（{filteredWorkspaces.length}
            {selectedProjectId && filteredWorkspaces.length !== snapshot.workspaces.length
              ? ` / ${snapshot.workspaces.length}`
              : ''}
            ）
          </h3>
          {selectedProjectPath ? (
            <span className="ov-chip" data-workspace-filter-path={selectedProjectPath}>
              按 projectPath 过滤：{selectedProjectPath}
            </span>
          ) : unresolvedProjectRoot ? (
            <span className="ov-chip" data-workspace-unresolved-project="true">
              该项目根路径尚未解析，暂不混入其他项目工作区
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="ov-btn ov-btn-ghost"
          onClick={() => controller.setActiveDrawer('none')}
        >
          收起
        </button>
      </div>

      {filteredWorkspaces.length === 0 ? (
        <p className="ov-muted" data-workspace-empty-reason={unresolvedProjectRoot ? 'unresolved-root' : 'none'}>
          {unresolvedProjectRoot
            ? '该项目根路径尚未解析，暂不混入其他项目工作区。'
            : '当前筛选范围内暂无工作区记录。'}
        </p>
      ) : (
        <div className="ov-env-grid">
          {filteredWorkspaces.map((ws) => {
            const writerRunId =
              typeof ws.writerRunId === 'string' && ws.writerRunId.trim().length > 0
                ? ws.writerRunId.trim()
                : null;
            const isUnknownWriter = writerRunId !== null && unknownWriterIds.has(writerRunId);

            return (
              <div
                key={ws.id}
                className="ov-env-card"
                data-workspace-id={ws.id}
                data-unknown-lock={String(isUnknownWriter)}
              >
                <div className="ov-env-card-top">
                  <span className={`ov-badge ${ws.kind === 'worktree' ? 'ov-tone-info' : ''}`}>
                    {ws.kind}
                  </span>
                  {writerRunId ? (
                    <span
                      className={`ov-badge ${isUnknownWriter ? 'ov-tone-red' : 'ov-tone-amber'}`}
                    >
                      {isUnknownWriter ? `⚠ 未停稳写锁: ${writerRunId}` : `写锁: ${writerRunId}`}
                    </span>
                  ) : (
                    <span className="ov-badge ov-tone-green">空闲</span>
                  )}
                </div>

                <div className="ov-mono ov-workspace-root">{ws.checkoutRoot}</div>
                <div className="ov-subtle ov-mono">
                  base: {ws.baseCommit ?? '—'}
                </div>

                <div className="ov-chips">
                  {ws.ownerCaseId ? (
                    <button
                      type="button"
                      className="ov-link-btn"
                      data-action="jump-workspace-case"
                      onClick={() => {
                        controller.setActiveDrawer('none');
                        void controller.selectCase(ws.ownerCaseId!);
                      }}
                    >
                      协作：{ws.ownerCaseId}
                    </button>
                  ) : null}
                  {writerRunId ? (
                    <button
                      type="button"
                      className="ov-link-btn"
                      data-action="jump-workspace-run"
                      onClick={() => {
                        controller.setActiveDrawer('none');
                        void controller.selectRun(writerRunId);
                      }}
                    >
                      写锁 Run：{writerRunId}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
