// packages/sidecar/src/service-query.ts — 10 个 overseer_query 视图路由（含热读 workers.json 目录与真实离线 reconcile）

import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEW_LIMIT_BOUNDS,
  extractActorConversationId,
  findDisallowedQueryKeys,
  isQueryViewName,
  isWorkerRuntimeState,
  type CaseState,
  type CaseTemplate,
  type DriverRegistryPort,
  type QueryViewName,
  type RunStatus,
  type WorkerRuntimeState,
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

const INTERNAL_WORKERS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'view',
  'projectId',
  'projectPath',
  'state',
  'keep',
  'leased',
  'adapter',
  'conversationId',
  'limit',
  'cursor',
]);

/** 统一处理全部 10 个 overseer_query 视图 + W2 内部 workers 视图（不修改 QUERY_VIEWS 枚举）。 */
export async function handleFullQueryView(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly store: StoreHandle;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader?: WorkersConfigLoader;
  readonly reconcileOptions?: ReconcileCodexOptions;
  readonly runsDir?: string;
}): Promise<unknown> {
  const { input, actor, store, drivers, workersLoader, reconcileOptions, runsDir } = params;
  const rawView = asOptStr(input['view']) ?? 'projects';

  // W2 内部 workers 视图路由（W3 再与 QUERY_VIEWS / tool-schemas.ts 原子切换）
  if (rawView === 'workers') {
    const unknownKeys = Object.keys(input).filter(
      (k) => input[k] !== undefined && !INTERNAL_WORKERS_QUERY_KEYS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `query(workers) 不支持参数：${unknownKeys.join(', ')}`,
        { reason: 'unsupported_query_param', details: { view: 'workers', unknownKeys } },
      );
    }
    const rawLimit = input['limit'];
    if (
      rawLimit !== undefined &&
      (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 50)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'query(workers) 的 limit 必须为 [1, 50] 范围内的整数。',
      );
    }
    const rawState = asOptStr(input['state']);
    if (rawState !== undefined && !isWorkerRuntimeState(rawState)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `无效的 query(workers).state：${rawState}`,
      );
    }
    const projectPath = resolveQueryProjectPath(input);
    return store.queryWorkersView({
      projectId: asOptStr(input['projectId']),
      projectPath,
      state: rawState as WorkerRuntimeState | undefined,
      keep: asOptBool(input['keep']),
      leased: asOptBool(input['leased']),
      adapter: asOptStr(input['adapter']),
      conversationId: asOptStr(input['conversationId']),
      limit: asOptNum(input['limit']),
      cursor: asOptStr(input['cursor']),
    });
  }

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
      const found = store.queryRequestView(requestId, 'external');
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
      const found = store.queryRunStatusView(runId, 'external');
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
      const found = store.queryRunDetailView(runId, 'external');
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
      const found = store.queryCaseStatusView(caseId);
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
      const found = store.queryCaseDetailView(caseId, {
        afterPostId: asOptNum(input['afterPostId']),
        limit: asOptNum(input['limit']),
        detail: detailMode,
        viewer: 'external',
      });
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
      return store.queryListRunsView({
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

    case 'case_list': {
      return store.queryCaseListView({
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

    case 'artifact': {
      return store.queryArtifactView({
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
      const includeWorkers = asOptBool(input['includeWorkers']) === true;
      const loader = workersLoader ?? new WorkersConfigLoader();
      const workersSnapshot = includeWorkers
        ? ((await loader.buildCatalogProjection(drivers)) as unknown as Readonly<Record<string, unknown>>)
        : undefined;
      return {
        ...store.queryProjectsView({
          projectId: asOptStr(input['projectId']),
          projectPath,
          detail: detailMode,
          includeActivity: asOptBool(input['includeActivity']),
          includeWorkers,
          workersSnapshot,
        }),
        callerConversationId: extractActorConversationId(actor),
      };
    }

    case 'reconcile': {
      const runId = asOptStr(input['runId']);
      if (!runId) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'query(reconcile) 必须指定 runId。');
      }
      const target = store.queryReconcileTarget(runId, 'external');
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
