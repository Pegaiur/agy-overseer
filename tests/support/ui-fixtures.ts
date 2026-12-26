// tests/support/ui-fixtures.ts — 零 Node I/O、零 esbuild 的纯逻辑 UI 测试夹具工厂（兼容 test:portable 与 React 19 集成测试）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';

export type MakeRunOverrides = Partial<BoardRunProjection>;
export type MakeCaseOverrides = Partial<BoardCompactCaseProjection>;

/** 构造规范 BoardRunProjection 测试夹具（默认已完成、无盲审遮罩，按需局部覆盖）。 */
export function makeRun(overrides: MakeRunOverrides = {}): BoardRunProjection {
  const runId = overrides.runId ?? overrides.id ?? 'run-1';
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    id: overrides.id ?? runId,
    runId,
    caseId: overrides.caseId ?? 'case-1',
    segment: 1,
    triggerPostId: null,
    memberId: 'm1',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'sc-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: 'done',
    result: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
    preview: 'preview text',
    reportPreview: null,
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 128,
    diffBytes: 64,
    reportPath: '/demo/report.md',
    diffPath: '/demo/changes.diff',
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

/** 构造规范 BoardCompactCaseProjection 测试夹具。 */
export function makeCase(overrides: MakeCaseOverrides = {}): BoardCompactCaseProjection {
  const caseId = overrides.caseId ?? 'case-1';
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    caseId,
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: overrides.title ?? caseId,
    state: 'waiting',
    reason: 'ask_human',
    revision: 2,
    segment: 1,
    waitId: overrides.waitId ?? `${caseId}.s${overrides.segment ?? 1}`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

/** 基于紧凑 Case 构造完整 BoardCaseDetailProjection 测试夹具。 */
export function makeCaseDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<
    Pick<
      BoardCaseDetailProjection,
      'posts' | 'runs' | 'workspaces' | 'brief' | 'members' | 'config' | 'currentV' | 'currentQ'
    >
  > = {},
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: extra.brief ?? 'brief',
    actorSubject: 'host',
    config: extra.config ?? {},
    members: extra.members ?? [],
    returnHolds: {},
    currentV: extra.currentV ?? 1,
    currentQ: extra.currentQ ?? 10,
    posts: extra.posts ?? [],
    runs: extra.runs ?? [],
    workspaces: extra.workspaces ?? [],
  };
}

/** 构造规范 BoardPostProjection 测试夹具。 */
export function makePost(
  id: number,
  caseId: string,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId,
    segment: 1,
    kind,
    fromMember: 'rev1',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    ...extra,
  };
}

/** 构造规范 BoardWorkspaceProjection 测试夹具。 */
export function makeWs(
  id: string,
  ownerCaseId: string,
  writerRunId: string | null,
  checkoutRoot = '/demo/repo',
): BoardWorkspaceProjection {
  return {
    id,
    checkoutKey: `k-${id}`,
    checkoutRoot,
    repoKey: `r-${id}`,
    kind: 'direct',
    baseCommit: null,
    ownerCaseId,
    writerRunId,
    lifecycle: {},
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}
