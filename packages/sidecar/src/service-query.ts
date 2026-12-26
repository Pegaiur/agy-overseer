// packages/sidecar/src/service-query.ts — 10 个 overseer_query 视图路由（含热读 workers.json 目录与真实离线 reconcile）

import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  findDisallowedQueryKeys,
  isQueryViewName,
  type CaseState,
  type CaseTemplate,
  type DriverRegistryPort,
  type QueryViewName,
  type RunStatus,
  type StorePort,
} from '@ovsr/protocol';
import { assertAbsoluteLocalPathOrFileUri } from '@ovsr/platform';
import { reconcileCodexRun, type ReconcileCodexOptions } from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';
import { WorkersConfigLoader } from './workers.ts';

function asOptStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptNum(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function asOptBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function resolveQueryDetailMode(input: Record<string, unknown>): 'compact' | 'full' | undefined {
  const detail = asOptStr(input['detail']);
  const projection = asOptStr(input['projection']);
  if (detail !== undefined && detail !== 'compact' && detail !== 'full') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, "字段 detail 仅允许 'compact' 或 'full'。");
  }
  if (projection !== undefined && projection !== 'compact' && projection !== 'full') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, "字段 projection 仅允许 'compact' 或 'full'。");
  }
  if (detail !== undefined && projection !== undefined && detail !== projection) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '字段 detail 与 projection 冲突，请仅传其一或保持一致。',
      { reason: 'conflicting_projection_detail' },
    );
  }
  return detail ?? projection;
}

function resolveQueryProjectPath(input: Record<string, unknown>): string | undefined {
  const projectPath = asOptStr(input['projectPath']);
  if (projectPath === undefined) return undefined;
  if (asOptStr(input['projectId'])) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectPath 与 projectId 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  return assertAbsoluteLocalPathOrFileUri(projectPath, 'projectPath');
}

function validateSidecarQueryLimit(view: QueryViewName, rawLimit: unknown): void {
  if (rawLimit === undefined) return;
  const bounds = QUERY_VIEW_LIMIT_BOUNDS[view];
  if (!bounds) return;
  if (
    typeof rawLimit !== 'number' ||
    !Number.isSafeInteger(rawLimit) ||
    rawLimit < bounds.min ||
    rawLimit > bounds.max
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `query(${view}) 的 limit 必须为 [${bounds.min}, ${bounds.max}] 范围内的整数。`,
    );
  }
}

/** 统一处理全部 10 个 overseer_query 视图（共用声明式视图参数白名单、全出口盲审过滤、热读 workers.json 与离线 reconcile）。 */
export async function handleFullQueryView(params: {
  readonly input: Record<string, unknown>;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader?: WorkersConfigLoader;
  readonly reconcileOptions?: ReconcileCodexOptions;
  readonly runsDir?: string;
}): Promise<unknown> {
  const { input, store, drivers, workersLoader, reconcileOptions, runsDir } = params;
  const fullStore = store as Partial<StoreHandle>;
  const rawView = asOptStr(input['view']) ?? 'projects';
  if (!isQueryViewName(rawView)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `不支持的 query view=${rawView}。`, {
      reason: 'unsupported_query_view',
      details: { view: rawView },
    });
  }
  const view = rawView;
  const disallowedKeys = findDisallowedQueryKeys(view, input);
  if (disallowedKeys.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `query(${view}) 不支持参数：${disallowedKeys.join(', ')}`,
      {
        reason: 'unsupported_query_param',
        details: { view, unknownKeys: disallowedKeys },
      },
    );
  }
  validateSidecarQueryLimit(view, input['limit']);
  const detailMode = resolveQueryDetailMode(input);
  const projectPath = resolveQueryProjectPath(input);

  switch (view) {
    case 'request': {
      const requestId = asOptStr(input['requestId']);
      if (!requestId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(request) 必须指定 requestId。');
      }
      const found = fullStore.queryRequestView
        ? fullStore.queryRequestView(requestId, 'external')
        : store.queryRequest(requestId, 'external');
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到请求记录：${requestId}`, {
          reason: 'request_not_found',
          details: { requestId },
        });
      }
      return found;
    }

    case 'status': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(status) 必须指定 runId。');
      }
      const found = fullStore.queryRunStatusView
        ? fullStore.queryRunStatusView(runId, 'external')
        : store.queryRunStatus(runId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`, {
          reason: 'run_not_found',
        });
      }
      return found;
    }

    case 'detail': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(detail) 必须指定 runId。');
      }
      const found = fullStore.queryRunDetailView
        ? fullStore.queryRunDetailView(runId, 'external')
        : store.queryRunDetail(runId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`, {
          reason: 'run_not_found',
        });
      }
      return found;
    }

    case 'case_status': {
      const caseId = asOptStr(input['caseId']);
      if (!caseId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(case_status) 必须指定 caseId。');
      }
      const found = fullStore.queryCaseStatusView
        ? fullStore.queryCaseStatusView(caseId)
        : store.queryCaseStatus(caseId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
          reason: 'case_not_found',
        });
      }
      return found;
    }

    case 'case_detail': {
      const caseId = asOptStr(input['caseId']);
      if (!caseId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(case_detail) 必须指定 caseId。');
      }
      const found = fullStore.queryCaseDetailView
        ? fullStore.queryCaseDetailView(caseId, {
            afterPostId: asOptNum(input['afterPostId']),
            limit: asOptNum(input['limit']),
            detail: detailMode,
            viewer: 'external',
          })
        : store.queryCaseDetail(caseId);
      if (!found) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
          reason: 'case_not_found',
        });
      }
      return found;
    }

    case 'list': {
      let strictCaseId: string | undefined;
      if (Object.prototype.hasOwnProperty.call(input, 'caseId') && input['caseId'] !== undefined) {
        strictCaseId = asOptStr(input['caseId']);
        if (!strictCaseId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(list) 的 caseId 必须为非空字符串。', {
            reason: 'invalid_case_id',
          });
        }
      }
      if (fullStore.queryListRunsView) {
        return fullStore.queryListRunsView({
          caseId: strictCaseId,
          projectId: asOptStr(input['projectId']),
          projectPath,
          conversationId: asOptStr(input['conversationId']),
          adapter: asOptStr(input['adapter']),
          status: asOptStr(input['status']) as RunStatus | undefined,
          threadId: asOptStr(input['threadId']),
          detail: detailMode,
          limit: asOptNum(input['limit']),
          cursor: asOptStr(input['cursor']),
          viewer: 'external',
        });
      }
      return store.listRuns({
        caseId: strictCaseId,
        status: asOptStr(input['status']) as RunStatus | undefined,
        limit: asOptNum(input['limit']),
        cursor: asOptStr(input['cursor']),
      });
    }

    case 'case_list': {
      if (fullStore.queryCaseListView) {
        return fullStore.queryCaseListView({
          projectId: asOptStr(input['projectId']),
          projectPath,
          conversationId: asOptStr(input['conversationId']),
          state: asOptStr(input['state']) as CaseState | undefined,
          template: asOptStr(input['template']) as CaseTemplate | undefined,
          detail: detailMode,
          limit: asOptNum(input['limit']),
          cursor: asOptStr(input['cursor']),
        });
      }
      return store.listCases({
        projectId: asOptStr(input['projectId']),
        state: asOptStr(input['state']) as CaseState | undefined,
        limit: asOptNum(input['limit']),
        cursor: asOptStr(input['cursor']),
      });
    }

    case 'artifact': {
      if (!fullStore.queryArtifactView) {
        throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持 artifact 视图。');
      }
      return fullStore.queryArtifactView({
        runId: asOptStr(input['runId']),
        postId: asOptNum(input['postId']),
        kind: (asOptStr(input['kind']) as 'report' | 'diff' | undefined) ?? 'report',
        offset: asOptNum(input['offset']),
        limit: asOptNum(input['limit']),
        viewer: 'external',
        runsDir,
      });
    }

    case 'projects': {
      if (fullStore.queryProjectsView) {
        const includeWorkers = asOptBool(input['includeWorkers']) === true;
        const loader = workersLoader ?? new WorkersConfigLoader();
        const workersSnapshot = includeWorkers
          ? ((await loader.buildCatalogProjection(drivers)) as unknown as Readonly<Record<string, unknown>>)
          : undefined;
        return fullStore.queryProjectsView({
          projectId: asOptStr(input['projectId']),
          projectPath,
          includeActivity: asOptBool(input['includeActivity']),
          includeWorkers,
          workersSnapshot,
        });
      }
      const projects = store.listProjects();
      return { projects, workspaces: [] };
    }

    case 'reconcile': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(reconcile) 必须指定 runId。');
      }
      if (!fullStore.queryReconcileTarget) {
        throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持 reconcile 视图。');
      }
      const target = fullStore.queryReconcileTarget(runId, 'external');
      return await reconcileCodexRun(
        {
          runId: target.runId,
          cwd: target.cwd,
          turnId: target.turnId,
          binding: target.binding,
          input: target.input,
        },
        reconcileOptions,
      );
    }

    default:
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `不支持的 query view=${view}。`, {
        reason: 'unsupported_query_view',
        details: { view },
      });
  }
}
