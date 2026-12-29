// packages/store/src/queries-projects.ts — view='projects' 目录投影（支持 full/compact、路径筛选与工作树计数）

import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { decodeLocalPathOrFileUri, realpathSafe } from '@ovsr/platform';
import {
  collectCaseCandidatePaths,
  decodeAndFoldBoardPath,
  resolveBoardWorkspaceMatchPaths,
  rowMatchesWorkspacePaths,
} from './board-cursor.ts';
import type { SqliteDatabaseLike } from './db-types.ts';
import { mapWorkspaceRow } from './queries-row-mappers.ts';
import {
  getActivityCountsRead,
  listProjectsRead,
  type ProjectSummaryView,
  type WorkspaceView,
} from './queries.ts';
import {
  queryStandbySeatsRead,
  type StandbySeatSummary,
} from './queries-standby.ts';
import { mergeProjectGroupsByRoot } from './workspace-lookup.ts';

export interface QueryProjectsViewOptions {
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly detail?: 'compact' | 'full';
  readonly includeActivity?: boolean;
  readonly includeWorkers?: boolean;
  readonly workersSnapshot?: Readonly<Record<string, unknown>>;
  readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
  readonly now?: string;
}

export interface ProjectsViewResult {
  readonly projects: readonly ProjectSummaryView[];
  readonly workspaces?: readonly WorkspaceView[];
  readonly focusPath?: string;
  readonly asOf?: string;
  readonly activeRuns?: number;
  readonly activeCases?: number;
  readonly waitingCases?: number;
  readonly worktreeCount?: number;
  readonly worktreeBuffer?: Readonly<Record<string, unknown>>;
  readonly standbySeats?: readonly StandbySeatSummary[];
  readonly workers?: Readonly<Record<string, unknown>>;
}

export function workspaceMatchesPathSet(w: WorkspaceView, matchSet: ReadonlySet<string>): boolean {
  if (matchSet.has(decodeAndFoldBoardPath(w.checkoutRoot))) return true;
  if (
    typeof w.lifecycle['sourceCheckoutRoot'] === 'string' &&
    w.lifecycle['sourceCheckoutRoot'].length > 0 &&
    matchSet.has(decodeAndFoldBoardPath(w.lifecycle['sourceCheckoutRoot']))
  ) {
    return true;
  }
  if (
    typeof w.lifecycle['worktreeCwd'] === 'string' &&
    w.lifecycle['worktreeCwd'].length > 0 &&
    matchSet.has(decodeAndFoldBoardPath(w.lifecycle['worktreeCwd']))
  ) {
    return true;
  }
  return false;
}

/** view='projects'：默认/full 返回 projects[] + workspaces[]；compact 省略 workspaces 键并按需走轻量工作树计数。 */
export function queryProjectsView(
  db: SqliteDatabaseLike,
  options?: QueryProjectsViewOptions,
): ProjectsViewResult {
  if (options?.projectId && options?.projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }

  const isCompact = options?.detail === 'compact';
  let projectGroups = mergeProjectGroupsByRoot(listProjectsRead(db));

  let focusPath: string | undefined;
  let matchSet: ReadonlySet<string> | null = null;
  let hasEmptyProjectIdMatch = false;

  if (options?.projectPath) {
    const localPath = decodeLocalPathOrFileUri(options.projectPath);
    focusPath = realpathSafe(localPath);
    const matchPaths = resolveBoardWorkspaceMatchPaths(db, { projectPath: localPath });
    matchSet = new Set(matchPaths);
    projectGroups = projectGroups.filter((g) =>
      matchSet!.has(decodeAndFoldBoardPath(g.summary.projectRoot)),
    );
  } else if (options?.projectId) {
    const targetPid = options.projectId;
    projectGroups = projectGroups.filter(
      (g) => g.summary.projectId === targetPid || g.memberProjectIds.has(targetPid),
    );
    const matchPaths = resolveBoardWorkspaceMatchPaths(db, { projectId: targetPid });
    matchSet = new Set(matchPaths);
    hasEmptyProjectIdMatch = matchPaths.length === 0;
  }

  let workspaces: WorkspaceView[] | undefined;
  if (!isCompact) {
    const wsRows = db
      .prepare(`SELECT * FROM workspaces ORDER BY updated_at DESC, id ASC`)
      .all() as Array<Record<string, unknown>>;
    const allWorkspaces = wsRows.map((row) => mapWorkspaceRow(row));
    if (options?.projectPath && matchSet) {
      workspaces = allWorkspaces.filter((w) => workspaceMatchesPathSet(w, matchSet!));
    } else if (options?.projectId && matchSet) {
      workspaces = hasEmptyProjectIdMatch
        ? []
        : allWorkspaces.filter((w) => workspaceMatchesPathSet(w, matchSet!));
    } else {
      workspaces = allWorkspaces;
    }
  }

  const projects: ProjectSummaryView[] = projectGroups.map((g) => g.summary);

  let activityExtra: Record<string, unknown> = {};
  if (options?.includeActivity) {
    let activeRuns = 0;
    let activeCases = 0;
    let waitingCases = 0;
    if (matchSet) {
      const caseRows = db
        .prepare(`SELECT id, state, project_root, config_json FROM cases WHERE state IN ('running', 'waiting')`)
        .all() as Array<{ id: string; state: string; project_root: string; config_json: string | null }>;
      for (const c of caseRows) {
        if (collectCaseCandidatePaths(c.project_root, c.config_json).some((f) => matchSet!.has(f))) {
          if (c.state === 'running') activeCases += 1;
          else if (c.state === 'waiting') waitingCases += 1;
        }
      }
      const runRows = db
        .prepare(
          `SELECT r.id, c.project_root, c.config_json, w.checkout_root, w.lifecycle_json
           FROM runs r
           JOIN cases c ON c.id = r.case_id
           LEFT JOIN workspaces w ON w.id = r.workspace_id
           WHERE r.status IN ('starting', 'running', 'stopping')`,
        )
        .all() as Array<{
        id: string;
        project_root: string;
        config_json: string | null;
        checkout_root: string | null;
        lifecycle_json: string | null;
      }>;
      for (const r of runRows) {
        if (
          rowMatchesWorkspacePaths(
            r.project_root,
            r.config_json,
            r.checkout_root,
            r.lifecycle_json,
            matchSet,
          )
        ) {
          activeRuns += 1;
        }
      }
    } else {
      const counts = getActivityCountsRead(db);
      activeRuns = counts.activeRuns;
      activeCases = counts.activeCases;
      waitingCases = counts.waitingCases;
    }

    let worktreeCount = 0;
    if (workspaces !== undefined) {
      worktreeCount = workspaces.filter((w) => w.kind === 'worktree').length;
    } else if (!matchSet) {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM workspaces WHERE kind = 'worktree'`)
        .get() as { cnt?: number } | undefined;
      worktreeCount = Number(row?.cnt ?? 0);
    } else if (!hasEmptyProjectIdMatch && matchSet.size > 0) {
      const wtRows = db
        .prepare(`SELECT * FROM workspaces WHERE kind = 'worktree' ORDER BY updated_at DESC, id ASC`)
        .all() as Array<Record<string, unknown>>;
      for (const row of wtRows) {
        if (workspaceMatchesPathSet(mapWorkspaceRow(row), matchSet)) {
          worktreeCount += 1;
        }
      }
    }

    const standbySeats = queryStandbySeatsRead(db, {
      matchSet,
      hasEmptyProjectIdMatch,
    });

    activityExtra = {
      asOf: options.now ?? new Date().toISOString(),
      activeRuns,
      activeCases,
      waitingCases,
      worktreeCount,
      worktreeBuffer: options.worktreeBuffer ?? {
        total: worktreeCount,
        ...(focusPath ? { focusPath } : {}),
      },
      standbySeats,
    };
  }

  return {
    projects,
    ...(workspaces !== undefined ? { workspaces } : {}),
    ...(focusPath ? { focusPath } : {}),
    ...activityExtra,
    ...(options?.includeWorkers && options.workersSnapshot ? options.workersSnapshot : {}),
  };
}
