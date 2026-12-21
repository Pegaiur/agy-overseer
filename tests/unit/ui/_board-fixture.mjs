// tests/unit/ui/_board-fixture.mjs — 实况看板单测共享构造辅助（纯 JS 内存对象，跨平台洁净）。

export const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

export function nodeText(node) {
  if (!node) return '';
  return [node.textContent || '', ...(node.childNodes || []).map(nodeText)].filter(Boolean).join(' ');
}

export function ok(data) {
  return { structuredContent: { ok: true, data } };
}

export function errRes(code, message) {
  return { structuredContent: { ok: false, error: { code, message, next: 'none' } } };
}

export function findRunCard(root, runId) {
  return root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-run-id') === runId)[0];
}

export function findCaseCard(root, caseId) {
  return root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-case-id') === caseId)[0];
}

export function findTrigger(card) {
  return card.findAll(
    (n) =>
      n.tagName === 'BUTTON' &&
      (n.getAttribute('data-action') === 'toggle-detail' ||
        n.getAttribute('data-action') === 'toggle-case-detail'),
  )[0];
}

export function makeRun(overrides = {}) {
  return {
    runId: 'r1',
    caseId: 'case-single-1',
    projectId: 'agy-overseer',
    conversationId: 'conv-12345678',
    adapter: 'agy-acp',
    profile: 'worker',
    role: 'acp',
    isolation: 'direct',
    title: '示例运行',
    status: 'completed',
    canStop: false,
    canOpenScene: false,
    warnings: [],
    createdAt: 1700000000000,
    startedAt: 1700000000100,
    updatedAt: 1700000005000,
    endedAt: 1700000005000,
    ...overrides,
  };
}

export function makeCase(overrides = {}) {
  return {
    caseId: 'c1',
    template: 'review_loop',
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    conversationId: 'conv-12345678',
    title: '原树返工盲审委托',
    state: 'running',
    reason: 'started',
    revision: 2,
    segment: 1,
    waitId: 'c1.s1',
    remainingRuns: 4,
    blindReviewPending: false,
    activeRunCount: 0,
    currentV: 11,
    currentQ: 12,
    members: [
      { id: 'author', alias: '作者', role: 'author', workerId: 'worker', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
      { id: 'rev-a', alias: '盲审A', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
    ],
    createdAt: 1700000000000,
    updatedAt: 1700000004000,
    closedAt: null,
    ...overrides,
  };
}

export function makeCaseDetail(c, overrides = {}) {
  return {
    ...c,
    brief: '完成缺陷修复并接受独立盲审。',
    returnHolds: {},
    workspaces: [
      {
        id: 'ws-1',
        kind: 'worktree',
        checkoutRoot: 'C:\\wt\\demo-1',
        baseCommit: 'abcdef0123456789',
        ownerCaseId: c.caseId,
        writerRunId: null,
      },
    ],
    posts: [],
    runs: [],
    ...overrides,
  };
}

export function makeSnapshot(runs = [], cases = [], overrides = {}) {
  return {
    instanceId: 'inst-v4',
    asOf: 1700000005000,
    conversationId: 'conv-12345678',
    projects: ['agy-overseer'],
    workspaces: [
      {
        projectId: 'agy-overseer',
        checkoutRoot: 'W:\\demo',
        displayName: 'demo',
        isFocused: true,
        activeRuns: runs.filter((r) => ['starting', 'running', 'stopping'].includes(r.status)).length,
        activeCases: cases.filter((c) => c.state === 'running').length,
        waitingCases: cases.filter((c) => c.state === 'waiting').length,
        lastActiveAt: 1700000005000,
        available: true,
      },
    ],
    nextCursor: null,
    blockedBy: [],
    runs,
    cases,
    ...overrides,
  };
}

export function makeServerToolsApp({ snapshot, detailByRun = {}, detailByCase = {}, extra = {} } = {}) {
  const toolCalls = [];
  const app = {
    async connect() {},
    getHostCapabilities() {
      return extra.capabilities ?? { serverTools: {}, extensions: { 'com.google.antigravity/ui': { toggleAuxPane: true } } };
    },
    getHostContext() {
      return extra.hostContext ?? { theme: 'dark' };
    },
    async callServerTool(req) {
      toolCalls.push(req);
      if (req.name === 'overseer_board_list') {
        if (extra.onList) return extra.onList(req, toolCalls);
        return ok(snapshot);
      }
      if (req.name === 'overseer_board_detail') {
        if (extra.onDetail) return extra.onDetail(req, toolCalls);
        if (req.arguments.caseId && detailByCase[req.arguments.caseId]) {
          return ok(detailByCase[req.arguments.caseId]);
        }
        if (req.arguments.runId && detailByRun[req.arguments.runId]) {
          return ok(detailByRun[req.arguments.runId]);
        }
      }
      if (req.name === 'overseer_stop') {
        if (extra.onStop) return extra.onStop(req, toolCalls);
        return ok({ stopped: true });
      }
      if (req.name === 'overseer_open_scene') {
        if (extra.onOpenScene) return extra.onOpenScene(req, toolCalls);
        return ok({ scene: { kind: 'project', opened: true, label: '工作现场', copyId: 'W:\\demo' } });
      }
      return ok({});
    },
  };
  return { app, toolCalls };
}
