// tests/integration/v6-w4-r1-regressions.test.ts — V6 Wave 4 盲审 R1 回归套件（P1-1 外部详情脱敏、P1-2 跨房同版本刷新 React 闭环、P2-1/P2-4 游标路径扫描与 SQL 最新 Run）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { probeWorkspace, realpathSafe } from '@ovsr/platform';
import {
  BOARD_TOOL_NAMES,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardListPayload,
} from '@ovsr/protocol/ui';
import { listBoardRead, openStore, queryBoardCaseDetailRead } from '@ovsr/store';
import {
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
  type MountBoardOptions,
} from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  makeCase as baseMakeCase,
  makeCaseDetail as baseMakeCaseDetail,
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

test('P1-1 回归：外部 case_detail 与 board_detail 彻底剥离 explicitMemoryKey / memoryKey / sessionKey / threadId（含成员与 config），保留 seatKind / workerInstanceId 与内部读取', async () => {
  const dir = makeTempDir('ovsr-v6-w4-p1-1-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const store = await openStore(dbPath);
  try {
    const ws = await probeWorkspace(repoDir);

    // 1. 创建带显式 memoryKey / sessionKey / threadId 的持久 Worker
    const created = store.createWorkerDispatch({
      requestId: 'req-p1-worker-1',
      instanceId: 'sc-p1',
      projectId: 'proj-p1',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: ws,
      title: '带显式记忆键的持久 Worker',
      brief: '排查敏感键脱敏',
      keep: true,
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      memoryKey: 'secret-mem-key-alpha',
      explicitMemoryKey: 'secret-mem-key-alpha',
      sessionKey: 'codex-thread:secret-thr-alpha',
      threadId: 'secret-thr-alpha',
    });

    // 先将首轮 Run 结算完结以令 Worker 空闲可借入
    store.commitRunSettlementAndAdvance({
      runId: created.runId,
      instanceId: 'sc-p1',
      status: 'completed',
      reason: 'completed',
      result: { text: '首轮完成' },
    });

    // 2. 将该持久 Worker 借入 V6 Room，使借入席继承 explicitMemoryKey / sessionKey
    const opened = store.openV6Room({
      requestId: 'req-p1-room-1',
      instanceId: 'sc-p1',
      projectId: 'proj-p1',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: ws,
      title: '借入敏感键持久 Worker 的房间',
      brief: '核对借入席脱敏',
      policy: null,
      blind: false,
      members: [
        {
          id: 'borrowed-adv',
          role: 'advisor',
          access: 'read',
          purpose: 'consult',
          borrowWorkerId: created.workerId,
        },
      ],
    });

    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    try {
      for (const targetId of [created.workerId, opened.caseId]) {
        const extCase = store.queryCaseDetail(targetId, { viewer: 'external' });
        const extBoard = queryBoardCaseDetailRead(rawDb, targetId, { viewer: 'external' });
        assert.ok(extCase);
        assert.ok(extBoard);

        const sensitiveKeys = [
          'memoryKey',
          'explicitMemoryKey',
          'sessionKey',
          'threadId',
          'sessionId',
          'resumeSessionId',
        ] as const;

        for (const detail of [extCase, extBoard]) {
          for (const key of sensitiveKeys) {
            assert.equal(key in detail.config, false, `${targetId} 外部 config 不得泄露 ${key}`);
          }
          const m = detail.members[0]!;
          for (const key of sensitiveKeys) {
            assert.equal(key in m, false, `${targetId} 外部 member 不得泄露 ${key}`);
          }
          assert.equal(m['workerInstanceId'], created.workerId);
          assert.ok(m['seatKind'] === 'standalone' || m['seatKind'] === 'borrowed');
        }

        // 内部读取仍完整保留 explicitMemoryKey / memoryKey 供内核运行期消费
        const intCase = store.queryCaseDetail(targetId, { viewer: 'internal_gather' });
        assert.ok(intCase);
        assert.equal(intCase.members[0]?.['explicitMemoryKey'], 'secret-mem-key-alpha');
      }
    } finally {
      rawDb.close();
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-2 React 端到端回归：已加载尾页且打开借入 Worker 详情时，同版本 busy -> unresolved -> idle 实时更新列表与详情并触发详情刷新', async () => {
  const domEnv = createReactDomTestEnv(1280);
  const mountReactBoard = await loadMountReactBoard();
  let cleanup: (() => void) | null = null;
  try {
    let currentRuntimeState: 'busy' | 'unresolved' | 'idle' = 'busy';
    let detailFetchCount = 0;

    const makeBorrowedWorker = (
      runtimeState: 'busy' | 'unresolved' | 'idle',
    ): BoardCompactCaseProjection =>
      baseMakeCase({
        caseId: 'wrk-e2e-borrowed',
        projectId: 'proj-e2e',
        projectRoot: '/demo/e2e',
        conversationId: 'conv-e2e',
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
          runtimeState,
          profile: 'gpt-expert',
          adapter: 'codex-gpt',
          leasedCaseId: 'case-e2e-room',
          leasedMemberId: 'advisor-1',
        },
      });

    const tailCase = baseMakeCase({
      caseId: 'case-e2e-tail',
      projectId: 'proj-e2e',
      projectRoot: '/demo/e2e',
      conversationId: 'conv-e2e',
      template: 'consult',
      entityKind: 'room',
      policy: 'gather',
      state: 'closed',
      revision: 1,
      segment: 1,
      updatedAt: '2026-12-30T00:01:00.000Z',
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
          if (safeArgs['casesCursor'] === 'cur-tail-2') {
            const tailPayload: BoardListPayload = {
              instanceId: 'inst-e2e',
              conversationId: 'conv-e2e',
              hasConversationContext: true,
              runs: [],
              cases: [tailCase],
              nextCursor: null,
              casesNextCursor: null,
            };
            return { structuredContent: { ok: true, data: tailPayload } };
          }
          const firstPayload: BoardListPayload = {
            instanceId: 'inst-e2e',
            conversationId: 'conv-e2e',
            hasConversationContext: true,
            runs: [],
            cases: [makeBorrowedWorker(currentRuntimeState)],
            nextCursor: null,
            casesNextCursor: 'cur-tail-2',
            workers: [],
            activeWorkers: [],
          };
          return { structuredContent: { ok: true, data: firstPayload } };
        }
        if (name === BOARD_TOOL_NAMES.detail && safeArgs['caseId'] === 'wrk-e2e-borrowed') {
          detailFetchCount += 1;
          const detail: BoardCaseDetailProjection = baseMakeCaseDetail(
            makeBorrowedWorker(currentRuntimeState),
            {
              members: [
                {
                  id: 'm1',
                  role: 'worker',
                  seatKind: 'standalone',
                  workerInstanceId: 'wrk-e2e-borrowed',
                  profile: 'gpt-expert',
                  adapter: 'codex-gpt',
                  access: 'read',
                },
              ],
              posts: [],
              runs: [],
              workspaces: [],
            },
          );
          return { structuredContent: { ok: true, data: detail } };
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

    // 等待首屏渲染并点击加载更多历史（写入已加载尾页 hasLoadedCaseTail=true）
    await waitForDomCondition(
      () => domEnv.root.querySelector('[data-case-group="wrk-e2e-borrowed"]') !== null,
      '首屏渲染借入持久 Worker 卡',
    );
    const loadMoreBtn = domEnv.root.querySelector('button[data-action="load-more-history"]');
    assert.ok(loadMoreBtn, '应渲染加载更多历史按钮');
    loadMoreBtn.click();
    await waitForDomCondition(
      () => domEnv.root.querySelector('[data-case-group="case-e2e-tail"]') !== null,
      '加载第 2 页历史尾页',
    );

    // 点开借入 Worker 详情，核验初始为运行中（busy）
    domEnv.root.querySelector('article[data-case-id="wrk-e2e-borrowed"]')!.click();
    await waitForDomCondition(() => {
      const detailEl = domEnv.root.querySelector('[data-detail-case-id="wrk-e2e-borrowed"]');
      return detailEl !== null && detailEl.collectText().includes('运行中');
    }, '初始打开借入 Worker 详情显示运行中');
    const fetchesAtBusy = detailFetchCount;

    // 1. 服务端变为 unresolved（同 revision/segment/updatedAt）并触发刷新
    currentRuntimeState = 'unresolved';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const listCard = domEnv.root.querySelector('[data-case-group="wrk-e2e-borrowed"]');
      const detailEl = domEnv.root.querySelector('[data-detail-case-id="wrk-e2e-borrowed"]');
      return (
        listCard?.getAttribute('data-worker-runtime-state') === 'unresolved' &&
        detailEl !== null &&
        detailEl.collectText().includes('待核实')
      );
    }, '列表卡与已打开详情同步刷新为待核实（unresolved）');
    assert.ok(detailFetchCount > fetchesAtBusy, '同版本 runtimeState 变化必须触发详情重拉');
    const fetchesAtUnresolved = detailFetchCount;

    // 2. 服务端 release 后变为 idle（仍同 revision/segment/updatedAt）
    currentRuntimeState = 'idle';
    domEnv.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => {
      const listCard = domEnv.root.querySelector('[data-case-group="wrk-e2e-borrowed"]');
      const detailEl = domEnv.root.querySelector('[data-detail-case-id="wrk-e2e-borrowed"]');
      return (
        listCard?.getAttribute('data-worker-runtime-state') === 'idle' &&
        detailEl !== null &&
        detailEl.collectText().includes('空闲')
      );
    }, '列表卡与已打开详情同步刷新为空闲（idle）');
    assert.ok(detailFetchCount > fetchesAtUnresolved, '二次同版本 runtimeState 变化仍须触发详情重拉');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    domEnv.restoreGlobals();
  }
});

test('P2-1 / P2-4 回归：65 个活跃持久 Worker 中目标项目唯一实例排第 65 位时仍可被 listBoardRead(projectPath) 命中并返回精确最新 Run', async () => {
  const dir = makeTempDir('ovsr-v6-w4-p2-1-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const targetRepo = path.join(dir, 'target-repo');
  const otherRepo = path.join(dir, 'other-repo');
  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });

  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  try {
    const insCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, 'single', ?, ?, ?, 'brief', NULL, 'conv-scan', ?, '[{"id":"m1","purpose":"consult","access":"read"}]', 'waiting', 'standby_ready', 1, 1, 0, '{}', 0, 0, '2026-12-30T00:00:00.000Z', ?, NULL)`,
    );
    const insRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, 'm1', NULL, 'agy-acp', 'consult', 'read', 'sc-scan', '{}', ?, '{}', NULL, NULL, NULL, ?, NULL, 'bound', NULL, NULL, ?, ?, ?, ?, ?)`,
    );

    // 插入 64 个较新的其他项目持久 Worker
    for (let i = 0; i < 64; i += 1) {
      const wid = `wrk-other-${String(i).padStart(2, '0')}`;
      const ts = new Date(Date.UTC(2026, 11, 30, 1, 0, i)).toISOString();
      insCase.run(
        wid,
        'proj-other',
        otherRepo,
        `其他项目 Worker ${i}`,
        JSON.stringify({
          v6: {
            version: 6,
            kind: 'worker',
            keep: true,
            turnRetireOnClean: false,
            profile: 'worker',
            adapter: 'agy-acp',
            leasedCaseId: null,
            leasedMemberId: null,
            participatedCaseIds: [],
            retiredAt: null,
            retireReason: null,
          },
        }),
        ts,
      );
    }

    // 第 65 位（最旧 updated_at）为目标项目唯一持久 Worker，附 2 条历史 Run 验证 SQL 窗口函数只取最新 1 条
    const targetWid = 'wrk-target-65';
    insCase.run(
      targetWid,
      'proj-target',
      targetRepo,
      '目标项目第 65 位持久 Worker',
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
          participatedCaseIds: [],
          retiredAt: null,
          retireReason: null,
        },
      }),
      '2026-12-30T00:00:01.000Z',
    );
    insRun.run(
      'run-target-older',
      targetWid,
      JSON.stringify({ workerInstanceId: targetWid }),
      'failed',
      '2026-12-30T00:00:01.000Z',
      '2026-12-30T00:00:01.000Z',
      '2026-12-30T00:00:02.000Z',
      '2026-12-30T00:00:02.000Z',
      '2026-12-30T00:00:02.000Z',
    );
    insRun.run(
      'run-target-newest',
      targetWid,
      JSON.stringify({ workerInstanceId: targetWid }),
      'completed',
      '2026-12-30T00:00:03.000Z',
      '2026-12-30T00:00:03.000Z',
      '2026-12-30T00:00:04.000Z',
      '2026-12-30T00:00:04.000Z',
      '2026-12-30T00:00:04.000Z',
    );

    const board = listBoardRead(rawDb, { scope: 'all', projectPath: targetRepo, limit: 30 });
    assert.equal(
      board.activeWorkers.length,
      1,
      '游标扫描必须穿透首批 64 候选命中第 65 位的目标项目持久 Worker',
    );
    assert.equal(board.activeWorkers[0]?.workerId, targetWid);
    assert.equal(board.activeWorkers[0]?.latestRunId, 'run-target-newest');
    assert.equal(board.activeWorkers[0]?.latestRunStatus, 'completed');
    assert.equal(board.cases.length, 1);
    assert.equal(board.cases[0]?.caseId, targetWid);
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-2 静默轮询在途礼让回归：慢于轮询间隔的定向 Worker 详情在连续两轮静默刷新下不被重复发包淘汰，首个有效响应完整落地且显式选择仍可抢占', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.filters = { ...state.filters, adapter: 'agy-acp', status: 'running' };
  const room = baseMakeCase({ caseId: 'case-slow-room', template: 'consult', entityKind: 'room', policy: 'gather', state: 'running', activeRunCount: 1, updatedAt: '2026-12-30T00:10:00.000Z' });
  const makeSlowWorker = (rt: 'busy' | 'unresolved' | 'idle') =>
    baseMakeCase({
      caseId: 'wrk-slow-codex',
      template: 'single',
      entityKind: 'worker',
      policy: null,
      state: 'waiting',
      reason: 'standby_ready',
      revision: 2,
      segment: 1,
      updatedAt: '2026-12-30T00:05:00.000Z',
      workerMeta: { keep: true, runtimeState: rt, profile: 'gpt-expert', adapter: 'codex-gpt', leasedCaseId: 'case-slow-room', leasedMemberId: 'adv-1' },
    });

  const pendingResolvers: Array<(res: McpToolResultLike) => void> = [];
  let detailCalls = 0;
  const app: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'dark', displayMode: 'inline' }),
    callServerTool({ name, arguments: args }) {
      if (name === BOARD_TOOL_NAMES.list) {
        return Promise.resolve({
          structuredContent: { ok: true, data: { instanceId: 'inst-slow', conversationId: 'conv-slow', hasConversationContext: true, runs: [], cases: [room], nextCursor: null, casesNextCursor: null, unresolvedUnknownCount: 0 } },
        });
      }
      if (name === BOARD_TOOL_NAMES.detail && args?.['caseId'] === 'wrk-slow-codex') {
        detailCalls += 1;
        return new Promise<McpToolResultLike>((resolve) => { pendingResolvers.push(resolve); });
      }
      return Promise.resolve({ structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not found', next: 'query_status' } } });
    },
  };

  const ctrl = createBoardController({ app, state, onRender() {}, isDisposed: () => false });
  await ctrl.refreshList();
  state.selected = { kind: 'case', id: 'wrk-slow-codex' };
  state.caseDetails.set('wrk-slow-codex', baseMakeCaseDetail(makeSlowWorker('busy')));

  // 连续触发两轮静默刷新（模拟 3s 轮询遇 4s 慢详情响应）：仅发 1 次详情请求，第 2 轮静默礼让不淘汰在途请求 A
  await ctrl.refreshList({ silent: true });
  await ctrl.refreshList({ silent: true });
  assert.equal(detailCalls, 1, '同代在途详情刷新期间，次轮静默轮询必须礼让跳过重复发包');

  // 请求 A 返回 unresolved 并成功落地，随后新一轮静默刷新可再次正常发包
  pendingResolvers.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeSlowWorker('unresolved')) } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(state.caseDetails.get('wrk-slow-codex')?.workerMeta?.runtimeState, 'unresolved');

  // 显式选择（非 silent）遇在途慢响应时仍可正常抢占
  await ctrl.refreshList({ silent: true });
  assert.equal(detailCalls, 2);
  const explicitPromise = ctrl.selectCase('wrk-slow-codex');
  assert.equal(detailCalls, 3, '显式 selectCase 不受静默礼让限制，仍可抢占旧请求');
  pendingResolvers.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeSlowWorker('unresolved')) } });
  pendingResolvers.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeSlowWorker('idle')) } });
  await explicitPromise;
  assert.equal(state.caseDetails.get('wrk-slow-codex')?.workerMeta?.runtimeState, 'idle');
});

test('R5 回归：首次无缓存打开详情遇列表升版丢弃后标脏补拉（P1），以及在途迟到旧 workerMeta 不回退列表新态（P2）', async () => {
  // 1. P1：首次无缓存打开 Case，在途期间列表升至 rev=2 且静默礼让，随后旧 rev=1 被权威守卫丢弃 -> 必须标脏并在下轮补拉 rev=2
  const state1 = createInitialBoardState();
  state1.hasServerTools = true;
  let serverRev = 1;
  const makeCaseAtRev = (rev: number) =>
    baseMakeCase({
      caseId: 'case-cold-open',
      template: 'consult',
      entityKind: 'room',
      policy: 'gather',
      state: 'waiting',
      revision: rev,
      segment: 1,
      updatedAt: `2026-12-30T00:0${rev}:00.000Z`,
    });
  const detailResolvers1: Array<(res: McpToolResultLike) => void> = [];
  let detailCalls1 = 0;
  const app1: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'dark', displayMode: 'inline' }),
    callServerTool({ name, arguments: args }) {
      if (name === BOARD_TOOL_NAMES.list) {
        return Promise.resolve({
          structuredContent: { ok: true, data: { instanceId: 'inst-r5', conversationId: 'conv-r5', hasConversationContext: true, runs: [], cases: [makeCaseAtRev(serverRev)], nextCursor: null, casesNextCursor: null } },
        });
      }
      if (name === BOARD_TOOL_NAMES.detail && args?.['caseId'] === 'case-cold-open') {
        detailCalls1 += 1;
        return new Promise<McpToolResultLike>((resolve) => { detailResolvers1.push(resolve); });
      }
      return Promise.resolve({ structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not found', next: 'query_status' } } });
    },
  };
  const ctrl1 = createBoardController({ app: app1, state: state1, onRender() {}, isDisposed: () => false });
  await ctrl1.refreshList();
  const coldOpenPromise = ctrl1.selectCase('case-cold-open');
  assert.equal(detailCalls1, 1);

  // 在途期间静默刷新收到 rev=2（静默礼让不发新请求），随后旧 rev=1 返回被丢弃
  serverRev = 2;
  await ctrl1.refreshList({ silent: true });
  assert.equal(detailCalls1, 1);
  detailResolvers1.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeCaseAtRev(1)) } });
  await coldOpenPromise;
  assert.equal(state1.caseDetails.has('case-cold-open'), false);
  assert.equal(state1.staleCaseDetailIds.has('case-cold-open'), true, '无缓存首开因升版丢弃后必须标脏');

  // 下一轮静默刷新（列表仍为 rev=2）必须自动触发补拉并完整落地 rev=2 详情
  await ctrl1.refreshList({ silent: true });
  assert.equal(detailCalls1, 2, '标脏后下一轮刷新必须自动补拉 rev=2 完整详情');
  detailResolvers1.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeCaseAtRev(2)) } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(state1.caseDetails.get('case-cold-open')?.revision, 2);
  assert.equal(state1.staleCaseDetailIds.has('case-cold-open'), false);

  // 2. P2：在途详情读取 busy 延迟返回，期间同版本静默列表先收到 unresolved 且礼让 -> 迟到 busy 严禁将列表/详情回退为 busy
  const state2 = createInitialBoardState();
  state2.hasServerTools = true;
  let serverWorkerState: 'busy' | 'unresolved' = 'busy';
  const makeW = (rt: 'busy' | 'unresolved') =>
    baseMakeCase({
      caseId: 'wrk-r5-delay',
      template: 'single',
      entityKind: 'worker',
      policy: null,
      state: 'waiting',
      reason: 'standby_ready',
      revision: 2,
      segment: 1,
      updatedAt: '2026-12-30T00:05:00.000Z',
      workerMeta: { keep: true, runtimeState: rt, profile: 'gpt-expert', adapter: 'codex-gpt', leasedCaseId: 'case-r5', leasedMemberId: 'adv-1' },
    });
  const detailResolvers2: Array<(res: McpToolResultLike) => void> = [];
  let detailCalls2 = 0;
  const app2: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'dark', displayMode: 'inline' }),
    callServerTool({ name, arguments: args }) {
      if (name === BOARD_TOOL_NAMES.list) {
        return Promise.resolve({
          structuredContent: { ok: true, data: { instanceId: 'inst-r5b', conversationId: 'conv-r5b', hasConversationContext: true, runs: [], cases: [makeW(serverWorkerState)], nextCursor: null, casesNextCursor: null } },
        });
      }
      if (name === BOARD_TOOL_NAMES.detail && args?.['caseId'] === 'wrk-r5-delay') {
        detailCalls2 += 1;
        return new Promise<McpToolResultLike>((resolve) => { detailResolvers2.push(resolve); });
      }
      return Promise.resolve({ structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not found', next: 'query_status' } } });
    },
  };
  const ctrl2 = createBoardController({ app: app2, state: state2, onRender() {}, isDisposed: () => false });
  await ctrl2.refreshList();
  const openBusyPromise = ctrl2.selectCase('wrk-r5-delay');
  assert.equal(detailCalls2, 1);

  // 在途期间静默列表收到同版本 unresolved（静默礼让不发新详情），随后迟到 busy 返回
  serverWorkerState = 'unresolved';
  await ctrl2.refreshList({ silent: true });
  assert.equal(state2.cases.find((c) => c.caseId === 'wrk-r5-delay')?.workerMeta?.runtimeState, 'unresolved');
  detailResolvers2.shift()!({ structuredContent: { ok: true, data: baseMakeCaseDetail(makeW('busy')) } });
  await openBusyPromise;
  assert.equal(
    state2.cases.find((c) => c.caseId === 'wrk-r5-delay')?.workerMeta?.runtimeState,
    'unresolved',
    '迟到详情严禁把列表已更新的 unresolved 回退为 busy',
  );
  assert.equal(
    state2.caseDetails.get('wrk-r5-delay')?.workerMeta?.runtimeState,
    'unresolved',
    '迟到详情严禁把详情 workerMeta 回退为 busy',
  );
  assert.equal(state2.staleCaseDetailIds.has('wrk-r5-delay'), true, '保留 stale 标记供下轮静默刷新补拉');
});
