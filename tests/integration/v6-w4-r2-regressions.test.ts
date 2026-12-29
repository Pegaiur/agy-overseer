// tests/integration/v6-w4-r2-regressions.test.ts — V6 Wave 4 盲审 R2 增量回归（P1-2 非首屏/跨筛选借入 Worker 刷新 + P2-4 窗口前 SQL 过滤行数上界）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { realpathSafe } from '@ovsr/platform';
import {
  BOARD_TOOL_NAMES,
  type BoardActiveWorkerSummary,
  type BoardCompactCaseProjection,
  type BoardListPayload,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';
import { listBoardRead, openStore } from '@ovsr/store';
import { queryWorkersViewRead } from '../../packages/store/src/queries-workers.ts';
import type { McpAppLike, McpToolResultLike, MountBoardOptions } from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  makeCase as baseMakeCase,
  makeCaseDetail as baseMakeCaseDetail,
  makeRun as baseMakeRun,
} from '../support/ui-fixtures.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_PKG_DIR = path.resolve(__dirname, '..', '..', 'packages', 'ui');

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function loadMountReactBoard(): Promise<(options?: MountBoardOptions) => Promise<() => void>> {
  const bundled = await esbuild.build({
    stdin: {
      contents: "export { mountReactBoard } from './src/react-mount.tsx';",
      resolveDir: UI_PKG_DIR,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    jsx: 'automatic',
    banner: {
      js: `import { createRequire as __ovsrReq } from 'node:module'; const require = __ovsrReq(${JSON.stringify(pathToFileURL(path.join(UI_PKG_DIR, 'package.json')).href)});`,
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const compiledJs = bundled.outputFiles[0]?.text ?? '';
  assert.ok(compiledJs.length > 0);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(compiledJs, 'utf8').toString('base64')}`;
  const mod = (await import(dataUrl)) as {
    mountReactBoard: (options?: MountBoardOptions) => Promise<() => void>;
  };
  return mod.mountReactBoard;
}

test('P1-2 非首屏与跨筛选借入 Worker 回归：经借入芯片打开不在列表中的持久 Worker（即使不返 activeWorkers 仅凭关联 Run 与全局计数）及位于第 2 页尾页的持久 Worker，同版本 busy -> unresolved -> idle 均实时刷新', async () => {
  const domEnv = createReactDomTestEnv(1280);
  const mountReactBoard = await loadMountReactBoard();
  let cleanup: (() => void) | null = null;
  try {
    let filteredWorkerState: 'busy' | 'unresolved' | 'idle' = 'busy';
    let tailWorkerState: 'busy' | 'unresolved' | 'idle' = 'busy';
    let offscreenRunInList = true;
    let unresolvedGlobalCount = 0;
    let omitActiveWorkersInResponse = true;
    let offscreenDetailFetches = 0;
    let tailDetailFetches = 0;

    const makeRunningRoom = (): BoardCompactCaseProjection =>
      baseMakeCase({
        caseId: 'case-room-running',
        projectId: 'proj-off',
        projectRoot: '/demo/off',
        conversationId: 'conv-off',
        template: 'consult',
        entityKind: 'room',
        policy: 'gather',
        state: 'running',
        revision: 1,
        segment: 1,
        activeRunCount: offscreenRunInList ? 1 : 0,
        updatedAt: '2026-12-30T00:10:00.000Z',
      });

    const makeOffscreenWorker = (rt: 'busy' | 'unresolved' | 'idle'): BoardCompactCaseProjection =>
      baseMakeCase({
        caseId: 'wrk-offscreen-filtered',
        projectId: 'proj-off',
        projectRoot: '/demo/off',
        conversationId: 'conv-off',
        template: 'single',
        entityKind: 'worker',
        policy: null,
        state: 'waiting',
        reason: 'standby_ready',
        revision: 2,
        segment: 1,
        remainingRuns: 0,
        activeRunCount: 0,
        updatedAt: '2026-12-30T00:05:00.000Z',
        workerMeta: {
          keep: true,
          runtimeState: rt,
          profile: 'gpt-expert',
          adapter: 'codex-gpt',
          leasedCaseId: 'case-room-running',
          leasedMemberId: 'advisor-off',
        },
      });

    const makeTailWorker = (rt: 'busy' | 'unresolved' | 'idle'): BoardCompactCaseProjection =>
      baseMakeCase({
        caseId: 'wrk-tail-only',
        projectId: 'proj-off',
        projectRoot: '/demo/off',
        conversationId: 'conv-off',
        template: 'single',
        entityKind: 'worker',
        policy: null,
        state: 'waiting',
        reason: 'standby_ready',
        revision: 3,
        segment: 1,
        remainingRuns: 0,
        activeRunCount: 0,
        updatedAt: '2026-12-30T00:02:00.000Z',
        workerMeta: {
          keep: true,
          runtimeState: rt,
          profile: 'agy-expert',
          adapter: 'agy-acp',
          leasedCaseId: 'case-room-running',
          leasedMemberId: 'advisor-tail',
        },
      });

    const borrowedRun: BoardRunProjection = baseMakeRun({
      runId: 'run-borrowed-offscreen',
      caseId: 'case-room-running',
      projectId: 'proj-off',
      conversationId: 'conv-off',
      memberId: 'advisor-off',
      workerInstanceId: 'wrk-offscreen-filtered',
      adapter: 'codex-gpt',
      status: 'running',
      endedAt: null,
      releasedAt: null,
      updatedAt: '2026-12-30T00:10:00.000Z',
    });

    const makeActiveWorkers = (): readonly BoardActiveWorkerSummary[] => [
      {
        workerId: 'wrk-offscreen-filtered',
        title: '被筛选排除的借入 Worker',
        profile: 'gpt-expert',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        keep: true,
        runtimeState: filteredWorkerState,
        leasedCaseId: 'case-room-running',
        leasedMemberId: 'advisor-off',
        projectId: 'proj-off',
        projectRoot: '/demo/off',
        conversationId: 'conv-off',
        updatedAt: '2026-12-30T00:05:00.000Z',
        latestRunId: 'run-borrowed-offscreen',
        latestRunStatus:
          filteredWorkerState === 'busy'
            ? 'running'
            : filteredWorkerState === 'unresolved'
              ? 'unknown'
              : 'completed',
      },
      {
        workerId: 'wrk-tail-only',
        title: '仅位于尾页的借入 Worker',
        profile: 'agy-expert',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        keep: true,
        runtimeState: tailWorkerState,
        leasedCaseId: 'case-room-running',
        leasedMemberId: 'advisor-tail',
        projectId: 'proj-off',
        projectRoot: '/demo/off',
        conversationId: 'conv-off',
        updatedAt: '2026-12-30T00:02:00.000Z',
        latestRunId: null,
        latestRunStatus: null,
      },
    ];

    const app: McpAppLike = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {}, updateModelContext: { text: {} } };
      },
      getHostContext() {
        return { theme: 'dark', displayMode: 'inline' };
      },
      async callServerTool({ name, arguments: args }): Promise<McpToolResultLike> {
        const safeArgs = args ?? {};
        if (name === BOARD_TOOL_NAMES.list) {
          if (safeArgs['casesCursor'] === 'cur-off-p2') {
            return {
              structuredContent: {
                ok: true,
                data: {
                  instanceId: 'inst-off',
                  conversationId: 'conv-off',
                  hasConversationContext: true,
                  runs: [],
                  cases: [makeTailWorker(tailWorkerState)],
                  nextCursor: null,
                  casesNextCursor: null,
                } satisfies BoardListPayload,
              },
            };
          }
          // 首屏仅返回运行中 Room（不含 wrk-offscreen-filtered，也不含第 2 页的 wrk-tail-only）
          return {
            structuredContent: {
              ok: true,
              data: {
                instanceId: 'inst-off',
                conversationId: 'conv-off',
                hasConversationContext: true,
                runs: offscreenRunInList ? [borrowedRun] : [],
                cases: [makeRunningRoom()],
                nextCursor: null,
                casesNextCursor: 'cur-off-p2',
                unresolvedUnknownCount: unresolvedGlobalCount,
                ...(omitActiveWorkersInResponse
                  ? {}
                  : { workers: [], activeWorkers: makeActiveWorkers() }),
              } satisfies BoardListPayload,
            },
          };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'case-room-running') {
          return {
            structuredContent: {
              ok: true,
              data: baseMakeCaseDetail(makeRunningRoom(), {
                members: [
                  {
                    id: 'advisor-off',
                    role: 'advisor',
                    seatKind: 'borrowed',
                    workerInstanceId: 'wrk-offscreen-filtered',
                    profile: 'gpt-expert',
                    adapter: 'codex-gpt',
                    access: 'read',
                  },
                ],
                posts: [],
                runs: [],
                workspaces: [],
              }),
            },
          };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'wrk-offscreen-filtered') {
          offscreenDetailFetches += 1;
          return {
            structuredContent: {
              ok: true,
              data: baseMakeCaseDetail(makeOffscreenWorker(filteredWorkerState), {
                members: [
                  {
                    id: 'm1',
                    role: 'worker',
                    seatKind: 'standalone',
                    workerInstanceId: 'wrk-offscreen-filtered',
                    profile: 'gpt-expert',
                    adapter: 'codex-gpt',
                    access: 'read',
                  },
                ],
                posts: [],
                runs: [],
                workspaces: [],
              }),
            },
          };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'wrk-tail-only') {
          tailDetailFetches += 1;
          return {
            structuredContent: {
              ok: true,
              data: baseMakeCaseDetail(makeTailWorker(tailWorkerState), {
                members: [
                  {
                    id: 'm1',
                    role: 'worker',
                    seatKind: 'standalone',
                    workerInstanceId: 'wrk-tail-only',
                    profile: 'agy-expert',
                    adapter: 'agy-acp',
                    access: 'read',
                  },
                ],
                posts: [],
                runs: [],
                workspaces: [],
              }),
            },
          };
        }
        return {
          structuredContent: {
            ok: false,
            error: { code: 'NOT_FOUND', message: 'not found', next: 'query_status' },
          },
        };
      },
    };

    cleanup = await mountReactBoard({ root: domEnv.root, app });

    // A. 打开运行中 Room 并通过借入席位芯片跳转至不在 state.cases 中的持久 Worker（此时不返回 activeWorkers，验证纯关联 Run + 全局计数路径）
    await waitForDomCondition(
      () => domEnv.root.querySelector('[data-case-group="case-room-running"]') !== null,
      '首屏渲染运行中 Room',
    );
    domEnv.root.querySelector('article[data-case-id="case-room-running"]')!.click();
    await waitForDomCondition(
      () => domEnv.root.querySelector('button[data-action="jump-borrowed-worker"]') !== null,
      'Room 详情渲染借入席位跳转芯片',
    );
    domEnv.root.querySelector('button[data-action="jump-borrowed-worker"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-offscreen-filtered"]');
      return el !== null && el.collectText().includes('运行中');
    }, '经借入芯片打开的非列表持久 Worker 初始显示运行中');
    const offFetches1 = offscreenDetailFetches;

    // 1. 房内 Run 转为 unknown 并离开运行中 runs 列表（同 revision/segment/updatedAt，且未返 activeWorkers）
    filteredWorkerState = 'unresolved';
    offscreenRunInList = false;
    unresolvedGlobalCount = 1;
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-offscreen-filtered"]');
      return el !== null && el.collectText().includes('待核实');
    }, '不在列表中且不依赖 activeWorkers 的已打开借入 Worker 详情自动刷新为待核实');
    assert.ok(offscreenDetailFetches > offFetches1);
    const offFetches2 = offscreenDetailFetches;

    // 2. release 后恢复 idle（仍同 revision/segment/updatedAt，不返 activeWorkers）
    filteredWorkerState = 'idle';
    unresolvedGlobalCount = 0;
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-offscreen-filtered"]');
      return el !== null && el.collectText().includes('空闲');
    }, '不在列表中且不依赖 activeWorkers 的已打开借入 Worker 详情自动刷新为空闲');
    assert.ok(offscreenDetailFetches > offFetches2);

    // B. 加载第 2 页尾页（含 wrk-tail-only，始终不出现在首屏），通过含 activeWorkers 的刷新验证尾页列表与已打开详情同步更新
    omitActiveWorkersInResponse = false;
    domEnv.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(
      () => domEnv.root.querySelector('[data-case-group="wrk-tail-only"]') !== null,
      '尾页加载出仅在尾页的持久 Worker',
    );
    domEnv.root.querySelector('article[data-case-id="wrk-tail-only"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-tail-only"]');
      return el !== null && el.collectText().includes('运行中');
    }, '尾页持久 Worker 详情初始显示运行中');
    const tailFetches1 = tailDetailFetches;

    tailWorkerState = 'unresolved';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const card = domEnv.root.querySelector('[data-case-group="wrk-tail-only"]');
      const detail = domEnv.root.querySelector('[data-detail-case-id="wrk-tail-only"]');
      return (
        card?.getAttribute('data-worker-runtime-state') === 'unresolved' &&
        detail !== null &&
        detail.collectText().includes('待核实')
      );
    }, '仅在尾页的持久 Worker 在首屏刷新后同步更新列表与已打开详情为待核实');
    assert.ok(tailDetailFetches > tailFetches1);

    tailWorkerState = 'idle';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const card = domEnv.root.querySelector('[data-case-group="wrk-tail-only"]');
      const detail = domEnv.root.querySelector('[data-detail-case-id="wrk-tail-only"]');
      return (
        card?.getAttribute('data-worker-runtime-state') === 'idle' &&
        detail !== null &&
        detail.collectText().includes('空闲')
      );
    }, '仅在尾页的持久 Worker 同步更新为空闲');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    domEnv.restoreGlobals();
  }
});

test('P2-4 回归：1 个目标 Worker 跨 10 个混合席位房间时，窗口 SQL 严格在窗口前过滤，返回行数不超过目标 Worker 数（<=1）', async () => {
  const dir = makeTempDir('ovsr-v6-w4-p2-4-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  try {
    const insCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-mix', ?, ?, 'brief', NULL, 'conv-mix', ?, '[{"id":"m1","purpose":"consult","access":"read"}]', ?, NULL, 1, 1, 0, '{}', 0, 0, '2026-12-30T00:00:00.000Z', ?, NULL)`,
    );
    const insRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, ?, NULL, 'agy-acp', 'consult', 'read', 'sc-mix', '{}', ?, '{}', NULL, NULL, NULL, 'completed', NULL, 'bound', NULL, NULL, ?, ?, ?, ?, ?)`,
    );

    const roomIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const rid = `case-mix-room-${String(i).padStart(2, '0')}`;
      roomIds.push(rid);
      const ts = new Date(Date.UTC(2026, 11, 30, 1, i, 0)).toISOString();
      insCase.run(
        rid,
        'consult',
        repoDir,
        `混合房间 ${i}`,
        JSON.stringify({
          v6: {
            version: 6,
            kind: 'room',
            policy: 'gather',
            blind: false,
            nextInlineSlot: 3,
            rosterRevision: 1,
            removedMemberIds: [],
          },
        }),
        'closed',
        ts,
      );
      // 每个房间放 2 个无关内联席 Run + 1 个无关其他借入 Worker Run + 1 个目标 Worker Run
      insRun.run(`run-inline-a-${i}`, rid, 'inline-a', '{}', ts, ts, ts, ts, ts);
      insRun.run(`run-inline-b-${i}`, rid, 'inline-b', '{}', ts, ts, ts, ts, ts);
      insRun.run(
        `run-other-borrowed-${i}`,
        rid,
        'other-adv',
        JSON.stringify({ workerInstanceId: `wrk-other-borrowed-${i}` }),
        ts,
        ts,
        ts,
        ts,
        ts,
      );
      insRun.run(
        `run-target-in-room-${i}`,
        rid,
        'target-adv',
        JSON.stringify({ workerInstanceId: 'wrk-target-single' }),
        ts,
        ts,
        ts,
        ts,
        ts,
      );
    }

    insCase.run(
      'wrk-target-single',
      'single',
      repoDir,
      '唯一目标持久 Worker',
      JSON.stringify({
        v6: {
          version: 6,
          kind: 'worker',
          keep: true,
          turnRetireOnClean: false,
          profile: 'agy-expert',
          adapter: 'agy-acp',
          leasedCaseId: null,
          leasedMemberId: null,
          participatedCaseIds: roomIds,
          retiredAt: null,
          retireReason: null,
        },
      }),
      'waiting',
      '2026-12-30T02:00:00.000Z',
    );

    const windowRowCounts: number[] = [];
    const spyDb = {
      exec(sql: string) {
        return rawDb.exec(sql);
      },
      prepare(sql: string) {
        const stmt = rawDb.prepare(sql);
        if (sql.includes('ROW_NUMBER() OVER')) {
          return {
            get: (...args: Parameters<typeof stmt.get>) => stmt.get(...args),
            run: (...args: Parameters<typeof stmt.run>) => stmt.run(...args),
            all: (...args: Parameters<typeof stmt.all>) => {
              const rows = stmt.all(...args);
              windowRowCounts.push(rows.length);
              return rows;
            },
          };
        }
        return stmt;
      },
    };

    const board = listBoardRead(spyDb as unknown as Parameters<typeof listBoardRead>[0], {
      scope: 'all',
      limit: 30,
    });
    const workersView = queryWorkersViewRead(
      spyDb as unknown as Parameters<typeof queryWorkersViewRead>[0],
      { limit: 20 },
    );

    assert.equal(board.activeWorkers.length, 1);
    assert.equal(board.activeWorkers[0]?.latestRunId, 'run-target-in-room-9');
    assert.equal(workersView.workers.length, 1);
    assert.equal(workersView.workers[0]?.latestRunId, 'run-target-in-room-9');
    assert.equal(windowRowCounts.length, 2, 'board_list 与 view=workers 均走同一窗口 SQL');
    for (const rowCount of windowRowCounts) {
      assert.equal(
        rowCount,
        1,
        `1 个目标 Worker 跨 10 个混合席位房间时窗口 SQL 仅允许返回 1 行，实得 ${rowCount} 行`,
      );
    }
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-2 跨驱动组合筛选 React 端到端回归：adapter=agy-acp + status=running 排除 Codex Run/Worker/计数/目录时，已打开借入 Codex Worker 仍实时同步 busy -> unresolved -> idle', async () => {
  const domEnv = createReactDomTestEnv(1280);
  const mountReactBoard = await loadMountReactBoard();
  let cleanup: (() => void) | null = null;
  try {
    let codexRuntimeState: 'busy' | 'unresolved' | 'idle' = 'busy';
    let codexDetailFetches = 0;

    const roomAgy = baseMakeCase({
      caseId: 'case-combo-e2e',
      projectId: 'proj-combo',
      projectRoot: '/demo/combo',
      conversationId: 'conv-combo',
      template: 'consult',
      entityKind: 'room',
      policy: 'gather',
      state: 'running',
      revision: 1,
      segment: 1,
      activeRunCount: 1,
      updatedAt: '2026-12-30T00:10:00.000Z',
    });

    const agyRun = baseMakeRun({
      runId: 'run-combo-agy',
      caseId: 'case-combo-e2e',
      projectId: 'proj-combo',
      conversationId: 'conv-combo',
      memberId: 'inline-agy',
      adapter: 'agy-acp',
      status: 'running',
      endedAt: null,
      releasedAt: null,
      updatedAt: '2026-12-30T00:10:00.000Z',
    });

    const makeCodexWorker = (rt: 'busy' | 'unresolved' | 'idle') =>
      baseMakeCase({
        caseId: 'wrk-combo-codex',
        projectId: 'proj-combo',
        projectRoot: '/demo/combo',
        conversationId: 'conv-combo',
        template: 'single',
        entityKind: 'worker',
        policy: null,
        state: 'waiting',
        reason: 'standby_ready',
        revision: 2,
        segment: 1,
        remainingRuns: 0,
        activeRunCount: 0,
        updatedAt: '2026-12-30T00:05:00.000Z',
        workerMeta: {
          keep: true,
          runtimeState: rt,
          profile: 'gpt-expert',
          adapter: 'codex-gpt',
          leasedCaseId: 'case-combo-e2e',
          leasedMemberId: 'adv-codex',
        },
      });

    const app: McpAppLike = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {}, updateModelContext: { text: {} } };
      },
      getHostContext() {
        return { theme: 'dark', displayMode: 'inline' };
      },
      async callServerTool({ name, arguments: args }): Promise<McpToolResultLike> {
        const safeArgs = args ?? {};
        if (name === BOARD_TOOL_NAMES.list) {
          // 模拟 adapter=agy-acp + status=running 组合筛选：列表完全不含 codex Run、codex Worker、codex activeWorkers，且 unresolvedUnknownCount 恒为 0
          return {
            structuredContent: {
              ok: true,
              data: {
                instanceId: 'inst-combo',
                conversationId: 'conv-combo',
                hasConversationContext: true,
                runs: [agyRun],
                cases: [roomAgy],
                nextCursor: null,
                casesNextCursor: null,
                unresolvedUnknownCount: 0,
                workers: [],
                activeWorkers: [],
              } satisfies BoardListPayload,
            },
          };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'case-combo-e2e') {
          return {
            structuredContent: {
              ok: true,
              data: baseMakeCaseDetail(roomAgy, {
                members: [
                  { id: 'inline-agy', role: 'peer', seatKind: 'inline', slotIndex: 1, profile: 'worker', adapter: 'agy-acp', access: 'read' },
                  { id: 'adv-codex', role: 'advisor', seatKind: 'borrowed', workerInstanceId: 'wrk-combo-codex', profile: 'gpt-expert', adapter: 'codex-gpt', access: 'read' },
                ],
                posts: [],
                runs: [],
                workspaces: [],
              }),
            },
          };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'wrk-combo-codex') {
          codexDetailFetches += 1;
          return {
            structuredContent: {
              ok: true,
              data: baseMakeCaseDetail(makeCodexWorker(codexRuntimeState), {
                members: [
                  { id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-combo-codex', profile: 'gpt-expert', adapter: 'codex-gpt', access: 'read' },
                ],
                posts: [],
                runs: [],
                workspaces: [],
              }),
            },
          };
        }
        return { structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not found', next: 'query_status' } } };
      },
    };

    cleanup = await mountReactBoard({ root: domEnv.root, app });
    await waitForDomCondition(
      () => domEnv.root.querySelector('[data-case-group="case-combo-e2e"]') !== null,
      '首屏渲染 AGY 房间',
    );
    domEnv.root.querySelector('article[data-case-id="case-combo-e2e"]')!.click();
    await waitForDomCondition(
      () => domEnv.root.querySelector('button[data-action="jump-borrowed-worker"]') !== null,
      '渲染借入 Codex 席位芯片',
    );
    domEnv.root.querySelector('button[data-action="jump-borrowed-worker"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-combo-codex"]');
      return el !== null && el.collectText().includes('运行中');
    }, '借入 Codex Worker 初始详情显示运行中');
    const fetches1 = codexDetailFetches;

    // 1. Codex Run 转为 unknown（list 侧全部 4 路信号均不变）
    codexRuntimeState = 'unresolved';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-combo-codex"]');
      return el !== null && el.collectText().includes('待核实');
    }, '跨驱动组合筛选下详情自动刷新为待核实');
    assert.ok(codexDetailFetches > fetches1);
    const fetches2 = codexDetailFetches;

    // 2. release 后恢复 idle
    codexRuntimeState = 'idle';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const el = domEnv.root.querySelector('[data-detail-case-id="wrk-combo-codex"]');
      return el !== null && el.collectText().includes('空闲');
    }, '跨驱动组合筛选下详情自动刷新为空闲');
    assert.ok(codexDetailFetches > fetches2);
  } finally {
    cleanup?.();
    await flushReactDom(1);
    domEnv.restoreGlobals();
  }
});
