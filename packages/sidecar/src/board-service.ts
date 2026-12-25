// packages/sidecar/src/board-service.ts — Sidecar 看板 IPC 处理（open_board / board_list / board_detail）

import {
  ContractError,
  ERROR_CODES,
  type BoardWorkspaceProjection,
  type DriverRegistryPort,
  type StorePort,
} from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import {
  BOARD_ARTIFACT_DEFAULT_LIMIT,
  BOARD_ARTIFACT_MAX_LIMIT,
  BOARD_ARTIFACT_MIN_LIMIT,
  BOARD_DEFAULT_LIMIT,
  BOARD_MAX_CURSOR_LENGTH,
  BOARD_MAX_LIMIT,
  BOARD_MIN_LIMIT,
  type StoreHandle,
  type WorktreeRetentionVerifier,
} from '@ovsr/store';
import { WorkersConfigLoader } from './workers.ts';

const BOARD_ID_INVALID_RE = /[\s\x00-\x1f\x7f]/;
const BOARD_LIST_ALLOWED_KEYS = new Set([
  'scope',
  'projectId',
  'projectPath',
  'adapter',
  'threadId',
  'status',
  'cursor',
  'casesCursor',
  'limit',
  'includeCatalog',
]);
const BOARD_DETAIL_RUN_KEYS = new Set(['runId']);
const BOARD_DETAIL_ARTIFACT_KEYS = new Set(['runId', 'artifactKind', 'offset', 'limit']);
const BOARD_DETAIL_CASE_KEYS = new Set(['caseId', 'afterPostId', 'limit']);

function assertClosedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `${label} 包含未授权字段：${unknown.join(', ')}`,
      { reason: 'unknown_fields' },
    );
  }
}

function assertBoardId(raw: unknown, field: 'runId' | 'caseId'): string {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 256 || BOARD_ID_INVALID_RE.test(raw)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${field} 必须为 1–256 字符且不含空白或控制字符。`,
      { reason: 'invalid_board_id' },
    );
  }
  return raw;
}

function asOptionalStrictString(
  raw: unknown,
  field: string,
  minLen = 1,
  maxLen = Number.MAX_SAFE_INTEGER,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${field} 必须为字符串。`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${field} 长度必须在 ${minLen}–${maxLen} 字符之间。`,
    );
  }
  return trimmed;
}

function asOptionalStrictInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${field} 必须为 [${min}, ${max}] 范围内的整数。`,
    );
  }
  return raw;
}

function asOptionalStrictBoolean(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${field} 必须为布尔值。`);
  }
  return raw;
}

function loadBoardWorkspacesWithFocus(
  fullStore: Partial<StoreHandle>,
  focusPath?: string,
): {
  readonly workspaces: readonly BoardWorkspaceProjection[];
  readonly worktreeBuffer: { readonly total: number; readonly focusPath?: string };
} {
  const rawList = fullStore.listBoardWorkspaces ? fullStore.listBoardWorkspaces() : [];
  let ordered = [...rawList];
  const normalizedFocus =
    typeof focusPath === 'string' && focusPath.trim().length > 0
      ? realpathSafe(focusPath.trim())
      : undefined;

  if (normalizedFocus) {
    const foldedFocus = foldPathKey(normalizedFocus);
    ordered.sort((a, b) => {
      const aMatch =
        foldPathKey(realpathSafe(a.checkoutRoot)) === foldedFocus ||
        (typeof a.lifecycle['sourceCheckoutRoot'] === 'string' &&
          foldPathKey(realpathSafe(a.lifecycle['sourceCheckoutRoot'])) === foldedFocus);
      const bMatch =
        foldPathKey(realpathSafe(b.checkoutRoot)) === foldedFocus ||
        (typeof b.lifecycle['sourceCheckoutRoot'] === 'string' &&
          foldPathKey(realpathSafe(b.lifecycle['sourceCheckoutRoot'])) === foldedFocus);
      if (aMatch !== bMatch) return aMatch ? -1 : 1;
      return 0;
    });
  }

  const worktreeCount = ordered.filter((w) => w.kind === 'worktree').length;
  return {
    workspaces: ordered,
    worktreeBuffer: {
      total: worktreeCount,
      ...(normalizedFocus ? { focusPath: normalizedFocus } : {}),
    },
  };
}

/** 处理 open_board：严格 {} 输入，并行加载工作区与公开 Worker 目录，固定 listBoard({ scope: 'all', limit: 3 })，不返回 casesNextCursor。 */
export async function handleOpenBoard(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly sessionRoot?: string;
  readonly instanceId: string;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader: WorkersConfigLoader;
  readonly runsDir?: string;
}): Promise<Record<string, unknown>> {
  const { input, actor, sessionRoot, instanceId, store, drivers, workersLoader, runsDir } = params;
  assertClosedKeys(input, new Set<string>(), 'open_board');

  const fullStore = store as Partial<StoreHandle>;
  if (!fullStore.listBoard) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板查询。');
  }

  const rawActorConversationId =
    typeof actor?.['conversationId'] === 'string' ? actor['conversationId'].trim() : '';
  const hasConversationContext = rawActorConversationId.length > 0;

  const [wsBundle, workersCatalog] = await Promise.all([
    Promise.resolve(loadBoardWorkspacesWithFocus(fullStore, sessionRoot)),
    workersLoader.buildCatalogProjection(drivers),
  ]);

  const board = fullStore.listBoard({ scope: 'all', limit: 3, runsDir });
  const counts = store.getActivityCounts();
  const activeCount = counts.activeRuns + counts.activeCases;

  return {
    instanceId,
    conversationId: rawActorConversationId || null,
    asOf: board.asOf,
    workspaces: wsBundle.workspaces,
    worktreeBuffer: wsBundle.worktreeBuffer,
    activeCount,
    activeRunCount: counts.activeRuns,
    activeCaseCount: counts.activeCases,
    waitingCaseCount: counts.waitingCases,
    unresolvedUnknownCount: board.unresolvedUnknownCount,
    totalRunCount: board.totalRunCount,
    totalCaseCount: board.totalCaseCount,
    hasConversationContext,
    runs: board.runs,
    cases: board.cases,
    bootstrapOnly: true,
    nextCursor: null,
    blockedBy: board.blockedBy,
    ...workersCatalog,
  };
}

/** 处理 board_list：封闭入参校验、双游标 Keyset 分页，透传只读 conversationId 与同筛选总数（严禁下发顶层 instanceId）。 */
export async function handleBoardList(params: {
  readonly input: Record<string, unknown>;
  readonly actor?: Readonly<Record<string, unknown>>;
  readonly store: StorePort;
  readonly drivers: DriverRegistryPort;
  readonly workersLoader: WorkersConfigLoader;
  readonly runsDir?: string;
}): Promise<Record<string, unknown>> {
  const { input, actor, store, drivers, workersLoader, runsDir } = params;
  assertClosedKeys(input, BOARD_LIST_ALLOWED_KEYS, 'board_list');

  const fullStore = store as Partial<StoreHandle>;
  if (!fullStore.listBoard) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板列表查询。');
  }

  const rawScope = asOptionalStrictString(input['scope'], 'scope') ?? 'all';
  if (rawScope !== 'all' && rawScope !== 'conversation') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 scope：${rawScope}`);
  }
  const projectId = asOptionalStrictString(input['projectId'], 'projectId');
  const projectPath = asOptionalStrictString(input['projectPath'], 'projectPath');
  if (projectId && projectPath) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'projectId 与 projectPath 互斥，禁止同时传入。',
      { reason: 'conflicting_workspace_selectors' },
    );
  }
  const adapter = asOptionalStrictString(input['adapter'], 'adapter');
  const threadId = asOptionalStrictString(input['threadId'], 'threadId', 1, 128);
  const status = asOptionalStrictString(input['status'], 'status');
  const cursor = asOptionalStrictString(input['cursor'], 'cursor', 1, BOARD_MAX_CURSOR_LENGTH);
  const casesCursor = asOptionalStrictString(
    input['casesCursor'],
    'casesCursor',
    1,
    BOARD_MAX_CURSOR_LENGTH,
  );
  const limit =
    asOptionalStrictInt(input['limit'], 'limit', BOARD_MIN_LIMIT, BOARD_MAX_LIMIT) ??
    BOARD_DEFAULT_LIMIT;
  const includeCatalog = asOptionalStrictBoolean(input['includeCatalog'], 'includeCatalog') ?? true;

  const rawActorConversationId =
    typeof actor?.['conversationId'] === 'string' ? actor['conversationId'].trim() : '';
  const hasConversationContext = rawActorConversationId.length > 0;
  const effectiveScope: 'all' | 'conversation' =
    rawScope === 'conversation' && hasConversationContext ? 'conversation' : 'all';
  const actorConversationId =
    effectiveScope === 'conversation' ? rawActorConversationId : undefined;

  const catalogFields = includeCatalog
    ? await (async () => {
        const [wsBundle, workersCatalog] = await Promise.all([
          Promise.resolve(loadBoardWorkspacesWithFocus(fullStore)),
          workersLoader.buildCatalogProjection(drivers),
        ]);
        return {
          workspaces: wsBundle.workspaces,
          ...workersCatalog,
        };
      })()
    : null;

  const board = fullStore.listBoard({
    scope: effectiveScope,
    conversationId: actorConversationId,
    projectId,
    projectPath,
    adapter,
    threadId,
    status,
    cursor,
    casesCursor,
    limit,
    runsDir,
  });

  return {
    conversationId: rawActorConversationId || null,
    asOf: board.asOf,
    runs: board.runs,
    cases: board.cases,
    nextCursor: board.nextCursor,
    casesNextCursor: board.casesNextCursor,
    activeRunCount: board.activeRunCount,
    activeCaseCount: board.activeCaseCount,
    waitingCaseCount: board.waitingCaseCount,
    unresolvedUnknownCount: board.unresolvedUnknownCount,
    totalRunCount: board.totalRunCount,
    totalCaseCount: board.totalCaseCount,
    hasConversationContext,
    blockedBy: board.blockedBy,
    ...(catalogFields ?? {}),
  };
}

/** 处理 board_detail 严格三分支：{ runId } / { runId, artifactKind, offset?, limit? } / { caseId, afterPostId?, limit? }。 */
export function handleBoardDetail(params: {
  readonly input: Record<string, unknown>;
  readonly store: StorePort;
  readonly runsDir?: string;
  readonly retentionVerifier?: WorktreeRetentionVerifier;
}): unknown {
  const { input, store, runsDir, retentionVerifier } = params;
  const fullStore = store as Partial<StoreHandle>;

  const hasRunId = input['runId'] !== undefined;
  const hasCaseId = input['caseId'] !== undefined;
  if (hasRunId === hasCaseId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'board_detail 必须且仅能提供 runId 或 caseId 之一。',
      { reason: 'invalid_detail_selector' },
    );
  }

  if (hasRunId) {
    const runId = assertBoardId(input['runId'], 'runId');
    const hasArtifactKind = input['artifactKind'] !== undefined;

    if (hasArtifactKind) {
      assertClosedKeys(input, BOARD_DETAIL_ARTIFACT_KEYS, 'board_detail(artifact)');
      const artifactKind = input['artifactKind'];
      if (artifactKind !== 'report' && artifactKind !== 'diff') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          "board_detail.artifactKind 仅允许 'report' 或 'diff'。",
        );
      }
      const offset = asOptionalStrictInt(input['offset'], 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0;
      const limit =
        asOptionalStrictInt(
          input['limit'],
          'limit',
          BOARD_ARTIFACT_MIN_LIMIT,
          BOARD_ARTIFACT_MAX_LIMIT,
        ) ?? BOARD_ARTIFACT_DEFAULT_LIMIT;
      if (!fullStore.queryBoardArtifactSlice) {
        throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板产物切片查询。');
      }
      return fullStore.queryBoardArtifactSlice({
        runId,
        artifactKind,
        offset,
        limit,
        runsDir,
        viewer: 'external',
      });
    }

    assertClosedKeys(input, BOARD_DETAIL_RUN_KEYS, 'board_detail(run)');
    if (!fullStore.queryBoardRunDetail) {
      throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板 Run 详情查询。');
    }
    const detail = fullStore.queryBoardRunDetail(runId, {
      runsDir,
      viewer: 'external',
      retentionVerifier,
    });
    if (!detail) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行：${runId}`, {
        reason: 'run_not_found',
      });
    }
    return detail;
  }

  assertClosedKeys(input, BOARD_DETAIL_CASE_KEYS, 'board_detail(case)');
  const caseId = assertBoardId(input['caseId'], 'caseId');
  const afterPostId =
    asOptionalStrictInt(input['afterPostId'], 'afterPostId', 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const limit = asOptionalStrictInt(input['limit'], 'limit', 1, 500) ?? 100;
  if (!fullStore.queryBoardCaseDetail) {
    throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Store 不支持看板 Case 详情查询。');
  }
  const caseDetail = fullStore.queryBoardCaseDetail(caseId, {
    afterPostId,
    limit,
    viewer: 'external',
  });
  if (!caseDetail) {
    throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`, {
      reason: 'case_not_found',
    });
  }
  return caseDetail;
}
