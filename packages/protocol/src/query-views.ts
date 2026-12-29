// packages/protocol/src/query-views.ts — overseer_query 11 视图允许参数与分页上限的单一真相源

export const QUERY_VIEWS = [
  'projects',
  'workers',
  'list',
  'detail',
  'status',
  'artifact',
  'request',
  'reconcile',
  'case_list',
  'case_detail',
  'case_status',
] as const;

export type QueryViewName = (typeof QUERY_VIEWS)[number];

const QUERY_VIEW_SET: ReadonlySet<string> = new Set<string>(QUERY_VIEWS);

export interface QueryLimitBounds {
  readonly min: number;
  readonly max: number;
}

/** 11 个 overseer_query 视图各自允许的参数键白名单（MCP 与 Sidecar 共享唯一真相源）。 */
export const QUERY_VIEW_ALLOWED_KEYS: Readonly<Record<QueryViewName, ReadonlySet<string>>> =
  Object.freeze({
    projects: new Set([
      'view',
      'projectId',
      'projectPath',
      'detail',
      'projection',
      'includeActivity',
      'includeWorkers',
    ]),
    workers: new Set([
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
    ]),
    list: new Set([
      'view',
      'caseId',
      'projectId',
      'projectPath',
      'conversationId',
      'adapter',
      'status',
      'threadId',
      'detail',
      'projection',
      'limit',
      'cursor',
    ]),
    detail: new Set(['view', 'runId']),
    status: new Set(['view', 'runId']),
    artifact: new Set(['view', 'runId', 'postId', 'kind', 'offset', 'limit']),
    request: new Set(['view', 'requestId']),
    reconcile: new Set(['view', 'runId']),
    case_list: new Set([
      'view',
      'projectId',
      'projectPath',
      'conversationId',
      'state',
      'template',
      'detail',
      'projection',
      'limit',
      'cursor',
    ]),
    case_detail: new Set([
      'view',
      'caseId',
      'afterPostId',
      'limit',
      'detail',
      'projection',
    ]),
    case_status: new Set(['view', 'caseId']),
  });

/** 全视图合法键并集（用于顶层未知字段首轮拦截）。 */
export const QUERY_ALL_KEYS: ReadonlySet<string> = new Set(
  QUERY_VIEWS.flatMap((v) => [...QUERY_VIEW_ALLOWED_KEYS[v]]),
);

/** 支持 projectPath 过滤的视图集合。 */
export const QUERY_PROJECT_PATH_VIEWS: ReadonlySet<QueryViewName> = new Set<QueryViewName>([
  'projects',
  'workers',
  'list',
  'case_list',
]);

/** 支持 detail / projection 投影级别的视图集合。 */
export const QUERY_PROJECTION_VIEWS: ReadonlySet<QueryViewName> = new Set<QueryViewName>([
  'projects',
  'list',
  'case_list',
  'case_detail',
]);

/** 支持 limit 的视图及其边界约束。 */
export const QUERY_VIEW_LIMIT_BOUNDS: Readonly<Partial<Record<QueryViewName, QueryLimitBounds>>> =
  Object.freeze({
    workers: Object.freeze({ min: 1, max: 50 }),
    list: Object.freeze({ min: 1, max: 50 }),
    case_list: Object.freeze({ min: 1, max: 50 }),
    case_detail: Object.freeze({ min: 1, max: 500 }),
    artifact: Object.freeze({ min: 4, max: 65536 }),
  });

export function isQueryViewName(value: string): value is QueryViewName {
  return QUERY_VIEW_SET.has(value);
}

/** 扫描并返回指定视图下不允许的非 undefined 参数键列表（Fail-Closed 拦截跨视图错传参数）。 */
export function findDisallowedQueryKeys(
  view: QueryViewName,
  input: Readonly<Record<string, unknown>>,
): readonly string[] {
  const allowed = QUERY_VIEW_ALLOWED_KEYS[view];
  const disallowed: string[] = [];
  for (const key of Object.keys(input)) {
    if (input[key] === undefined) continue;
    if (!allowed.has(key)) {
      disallowed.push(key);
    }
  }
  return disallowed;
}
