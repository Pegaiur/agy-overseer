// tests/integration/v6-w4-board-projection-and-ui.test.ts — Wave 4 真实 SQLite Store 看板投影 + React 19 mountReactBoard 端到端集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { listBoardRead, openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import type { McpAppLike, McpToolResultLike, MountBoardOptions } from '@ovsr/ui';
import { createNonWorkerEnv } from '../support/test-env.ts';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';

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

async function callMcpTool(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResultLike> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(resp?.result, `工具 ${name} 期望返回 result，实得：${JSON.stringify(resp)}`);
  return resp.result as McpToolResultLike;
}

test('Wave 4 端到端：真实 SQLite 看板投影（entityKind/policy/workerMeta/activeWorkers/脱敏）+ React 19 mountReactBoard 全交互闭环', async () => {
  const domEnv = createReactDomTestEnv(1280);
  const mountReactBoard = await loadMountReactBoard();

  const dir = makeTempDir('ovsr-v6-w4-int-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  // 预初始化库并写入真实 V6 + 历史 V5 + 临时隔离轮 + 占位数据
  const seedStore = await openStore(layout.dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(layout.dbPath);
  const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();

  const seedWorkerV6 = (opts: {
    keep: boolean;
    profile: string;
    leasedCaseId?: string | null;
    leasedMemberId?: string | null;
    participatedCaseIds?: readonly string[];
    retiredAt?: string | null;
    retireReason?: string | null;
  }) =>
    JSON.stringify({
      v6: {
        version: 6, kind: 'worker', keep: opts.keep, turnRetireOnClean: !opts.keep,
        profile: opts.profile, adapter: 'agy-acp',
        leasedCaseId: opts.leasedCaseId ?? null, leasedMemberId: opts.leasedMemberId ?? null,
        participatedCaseIds: opts.participatedCaseIds ?? [],
        retiredAt: opts.retiredAt ?? null, retireReason: opts.retireReason ?? null,
      },
    });
  const seedRoomV6 = (policy: 'verify_loop' | 'round_robin' | null, blind: boolean) =>
    JSON.stringify({
      v6: { version: 6, kind: 'room', policy, blind, nextInlineSlot: 2, rosterRevision: 1, removedMemberIds: [] },
    });

  try {
    db.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES ('ws-room-occ', ?, ?, ?, 'worktree', 'abc123', NULL, NULL, '{}', '2026-12-30T00:00:00.000Z', '2026-12-30T00:04:00.000Z')`,
    ).run(`dir:${fold(repoDir)}/wt-occ`, `${repoDir}/wt-occ`, `dir:${fold(repoDir)}`);

    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-w4', ?, ?, ?, NULL, 'conv-w4', ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, '2026-12-30T00:00:00.000Z', ?, ?)`,
    );

    // 1. 持久 Worker A：房外空闲（idle）
    insCase.run(
      'wrk-persist-idle', 'single', repoDir, '持久顾问 · 房外空闲', '持续探索仓内架构边界',
      seedWorkerV6({ keep: true, profile: 'worker' }),
      JSON.stringify([{ id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-persist-idle', profile: 'worker', adapter: 'agy-acp', purpose: 'consult', access: 'read' }]),
      'waiting', 'single_completed', 2, 1, 0, '2026-12-30T00:05:00.000Z', null,
    );

    // 2. 持久 Worker B：已借入房间 case-v6-room-verify，正在房内执行（跨房派生 runtimeState = 'busy'）
    insCase.run(
      'wrk-persist-leased', 'single', repoDir, '持久顾问 · 借入房间中', '被借入写审房间担任只读顾问',
      seedWorkerV6({ keep: true, profile: 'heavy-worker', leasedCaseId: 'case-v6-room-verify', leasedMemberId: 'advisor-borrowed', participatedCaseIds: ['case-v6-room-verify'] }),
      JSON.stringify([{ id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-persist-leased', profile: 'heavy-worker', adapter: 'agy-acp', purpose: 'consult', access: 'read' }]),
      'waiting', 'single_completed', 3, 1, 0, '2026-12-30T00:06:00.000Z', null,
    );

    // 3. 已退役持久 Worker（绝不能出现在 activeWorkers 中）
    insCase.run(
      'wrk-persist-retired', 'single', repoDir, '已退役持久 Worker', '已退役历史探索',
      seedWorkerV6({ keep: true, profile: 'worker', retiredAt: '2026-12-30T00:02:00.000Z', retireReason: 'done' }),
      JSON.stringify([{ id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-persist-retired', profile: 'worker', adapter: 'agy-acp', purpose: 'consult', access: 'read' }]),
      'closed', 'retired_by_host', 3, 1, 0, '2026-12-30T00:02:00.000Z', '2026-12-30T00:02:00.000Z',
    );

    // 4. 单发 keep: false 任务（必须按独立 Run 卡展示，不双层嵌套，且不进 activeWorkers）
    insCase.run(
      'wrk-oneshot-01', 'single', repoDir, '单发 keep:false 快速核查', '一次性只读核查',
      seedWorkerV6({ keep: false, profile: 'worker', retiredAt: '2026-12-30T00:03:00.000Z', retireReason: 'auto_retired_on_clean' }),
      JSON.stringify([{ id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-oneshot-01', profile: 'worker', adapter: 'agy-acp', purpose: 'consult', access: 'read' }]),
      'closed', 'single_completed', 2, 1, 0, '2026-12-30T00:03:00.000Z', '2026-12-30T00:03:00.000Z',
    );

    // 5. V6 协作房间 1（running · verify_loop · 含借入席位 advisor-borrowed 与敏感键待脱敏）
    insCase.run(
      'case-v6-room-verify', 'review_loop', repoDir, 'V6 写审闭环房间', '验证借入席位直达跳转与房内 Run 聚合',
      seedRoomV6('verify_loop', true),
      JSON.stringify([
        { id: 'author', role: 'author', seatKind: 'inline', slotIndex: 1, profile: 'worker', adapter: 'agy-acp', access: 'write', sessionKey: 'SECRET_SESSION_KEY' },
        { id: 'advisor-borrowed', role: 'advisor', seatKind: 'borrowed', workerInstanceId: 'wrk-persist-leased', profile: 'heavy-worker', adapter: 'agy-acp', access: 'read', threadId: 'SECRET_THREAD_ID' },
      ]),
      'running', null, 1, 1, 4, '2026-12-30T00:07:00.000Z', null,
    );

    // 6. V6 协作房间 2（waiting · round_robin · 含未释放 unknown 与遗留写锁占位红框）
    insCase.run(
      'case-v6-occ', 'salon', repoDir, 'V6 轮转占位核查房间', '验证 .ov-case-occupancy 占位红框零按钮',
      seedRoomV6('round_robin', false),
      JSON.stringify([{ id: 'p1', role: 'peer', seatKind: 'inline', slotIndex: 1, profile: 'worker', adapter: 'agy-acp', access: 'read' }]),
      'waiting', 'run_unknown', 2, 1, 2, '2026-12-30T00:04:00.000Z', null,
    );

    // 7. V6 盲审收集房间（waiting · gather + blind: true）
    insCase.run(
      'case-v6-blind-gather', 'consult', repoDir, 'V6 盲审收集房间', '验证盲审策略徽章与临时轮脱敏',
      seedRoomV6(null, true),
      JSON.stringify([{ id: 'r1', role: 'reviewer', seatKind: 'inline', slotIndex: 1, profile: 'gpt-expert', adapter: 'codex-gpt', access: 'read' }]),
      'waiting', 'consult_gathered', 2, 1, 1, '2026-12-30T00:03:30.000Z', null,
    );

    // 8. 历史 V5 存量房间（无 config.v6 字段 -> entityKind: 'legacy_v5'）
    insCase.run(
      'case-v5-legacy', 'consult', repoDir, '历史 V5 会诊记录', '存量 V5 数据无缝共存',
      '{}',
      JSON.stringify([{ id: 'm1', role: 'advisor', adapter: 'agy-acp', access: 'read' }]),
      'closed', 'closed_by_host', 2, 1, 0, '2026-12-30T00:01:00.000Z', '2026-12-30T00:01:00.000Z',
    );

    const insPost = db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, 1, 'control', 'host', NULL, NULL, NULL, ?, ?, '{}', '2026-12-30T00:04:00.000Z')`,
    );
    insPost.run(
      'case-v6-occ',
      'req-occ-exit',
      JSON.stringify({ exit: { class: 'fault', reason: 'run_unknown', anchor: { stage: 'salon_turn', sourceRunId: 'run-occ-unk' } } }),
    );

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, 'sc-seed', ?, ?, ?, ?, NULL, NULL, ?, ?, 'bound', ?, ?, '2026-12-30T00:01:00.000Z', '2026-12-30T00:01:05.000Z', ?, ?, ?)`,
    );

    // 借入持久 Worker 在房内运行中的 Run（case_id=case-v6-room-verify，execution_json.workerInstanceId=wrk-persist-leased）
    insRun.run(
      'run-borrowed-live',
      'case-v6-room-verify',
      'advisor-borrowed',
      null,
      'agy-acp',
      'consult',
      'read',
      '{}',
      JSON.stringify({ workerInstanceId: 'wrk-persist-leased' }),
      '{}',
      'agy-dir:worker:wrk-persist-leased',
      'running',
      null,
      '持久顾问正在房内响应问询',
      null,
      '2026-12-30T00:07:00.000Z',
      null,
      null,
    );

    // 单发 keep: false 的历史完成 Run
    insRun.run(
      'run-oneshot-done',
      'wrk-oneshot-01',
      'm1',
      null,
      'agy-acp',
      'consult',
      'read',
      '{}',
      JSON.stringify({ workerInstanceId: 'wrk-oneshot-01' }),
      '{}',
      null,
      'completed',
      null,
      '执行完成',
      JSON.stringify({ preview: '单发核查报告已完成' }),
      '2026-12-30T00:03:00.000Z',
      '2026-12-30T00:03:00.000Z',
      '2026-12-30T00:03:00.000Z',
    );

    // 未释放 unknown 占位 Run
    insRun.run(
      'run-occ-unk',
      'case-v6-occ',
      'p1',
      'ws-room-occ',
      'agy-acp',
      'consult',
      'read',
      '{}',
      '{}',
      '{}',
      null,
      'unknown',
      'stop_timeout',
      '停稳超时',
      JSON.stringify({ preview: '需要核实停稳后 release' }),
      '2026-12-30T00:04:00.000Z',
      '2026-12-30T00:04:00.000Z',
      null,
    );

    // 临时 Codex 隔离盲审轮（严禁泄露 threadId）
    insRun.run(
      'run-ephem-blind',
      'case-v6-blind-gather',
      'r1',
      null,
      'codex-gpt',
      'review',
      'read',
      JSON.stringify({ ephemeral: true, threadId: 'thr_secret_blind_001' }),
      '{}',
      JSON.stringify({ ephemeral: true, threadId: 'thr_secret_blind_001', sessionKey: 'codex-thread:thr_secret_blind_001' }),
      'codex-thread:thr_secret_blind_001',
      'completed',
      null,
      '盲审完成',
      JSON.stringify({ preview: '独立评审完成' }),
      '2026-12-30T00:03:30.000Z',
      '2026-12-30T00:03:30.000Z',
      '2026-12-30T00:03:30.000Z',
    );
    db.prepare(
      `UPDATE workspaces SET owner_case_id = 'case-v6-occ', writer_run_id = 'run-occ-writer' WHERE id = 'ws-room-occ'`,
    ).run();
  } finally {
    db.close();
    seedStore.close();
  }

  // 验证 Store 层直接投影断言
  const verifyStore = await openStore(layout.dbPath);
  try {
    const board = verifyStore.listBoard({ scope: 'all', limit: 30 });
    assert.equal(board.unresolvedUnknownCount, 1, 'unresolvedUnknownCount 口径保持不变');

    const byId = new Map(board.cases.map((c) => [c.caseId, c]));
    assert.equal(byId.get('wrk-persist-idle')?.entityKind, 'worker');
    assert.equal(byId.get('wrk-persist-idle')?.workerMeta?.keep, true);
    assert.equal(byId.get('wrk-persist-idle')?.workerMeta?.runtimeState, 'idle');

    // 跨房借入期间：wrk-persist-leased 虽自身 state='waiting'，但跨房聚合必须派生 runtimeState='busy'
    assert.equal(byId.get('wrk-persist-leased')?.entityKind, 'worker');
    assert.equal(byId.get('wrk-persist-leased')?.workerMeta?.runtimeState, 'busy');
    assert.equal(byId.get('wrk-persist-leased')?.workerMeta?.leasedCaseId, 'case-v6-room-verify');
    assert.equal(byId.get('wrk-persist-leased')?.workerMeta?.leasedMemberId, 'advisor-borrowed');

    assert.equal(byId.get('case-v6-room-verify')?.entityKind, 'room');
    assert.equal(byId.get('case-v6-room-verify')?.policy, 'verify_loop');
    assert.equal(byId.get('case-v6-occ')?.entityKind, 'room');
    assert.equal(byId.get('case-v6-occ')?.policy, 'round_robin');
    assert.equal(byId.get('case-v6-blind-gather')?.entityKind, 'room');
    assert.equal(byId.get('case-v6-blind-gather')?.policy, 'gather');
    assert.equal(byId.get('case-v6-blind-gather')?.blind, true);
    assert.equal(byId.get('case-v5-legacy')?.entityKind, 'legacy_v5');

    // Run 侧透出 workerInstanceId，且临时隔离轮严禁泄露 threadId
    const runById = new Map(board.runs.map((r) => [r.runId, r]));
    assert.equal(runById.get('run-borrowed-live')?.workerInstanceId, 'wrk-persist-leased');
    assert.equal(runById.get('run-oneshot-done')?.workerInstanceId, 'wrk-oneshot-01');
    const ephemRun = runById.get('run-ephem-blind')!;
    assert.equal(ephemRun.ephemeral, true);
    assert.equal(ephemRun.threadId, undefined);
    assert.equal(ephemRun.canOpenScene, false);
    assert.equal(JSON.stringify(ephemRun).includes('thr_secret_blind_001'), false);

    // activeWorkers 仅包含非退役持久 Worker（2 个：idle + leased），排除 retired 与 keep:false
    assert.deepEqual(
      board.activeWorkers.map((w) => w.workerId).sort(),
      ['wrk-persist-idle', 'wrk-persist-leased'],
    );
    const leasedSummary = board.activeWorkers.find((w) => w.workerId === 'wrk-persist-leased')!;
    assert.equal(leasedSummary.runtimeState, 'busy');
    assert.equal(leasedSummary.leasedCaseId, 'case-v6-room-verify');
    assert.equal(leasedSummary.latestRunId, 'run-borrowed-live');

    // queryBoardCaseDetail 外部脱敏保留 seatKind 与 workerInstanceId，剥离敏感键
    const roomDetail = verifyStore.queryBoardCaseDetail('case-v6-room-verify');
    assert.ok(roomDetail);
    const borrowedSeat = roomDetail.members.find((m) => m['id'] === 'advisor-borrowed');
    assert.ok(borrowedSeat);
    assert.equal(borrowedSeat['seatKind'], 'borrowed');
    assert.equal(borrowedSeat['workerInstanceId'], 'wrk-persist-leased');
    assert.equal('threadId' in borrowedSeat, false, '敏感 threadId 必须剥离');
    const authorSeat = roomDetail.members.find((m) => m['id'] === 'author');
    assert.ok(authorSeat);
    assert.equal('sessionKey' in authorSeat, false, '敏感 sessionKey 必须剥离');
  } finally {
    verifyStore.close();
  }

  // 启动真实 Sidecar + MCP，并通过 React 19 mountReactBoard 端到端挂载与点击验证
  // 注：startSidecar 的 recover() 会把旧 instance 'sc-seed' 的 running Run 恢复为未释放 unknown，
  // 顺带验证跨房 unresolved 派生；同时通过真实 overseer_dispatch(keep:true) 保持 1 条真正在途 busy 持久 Worker。
  const registry = new DriverRegistry().registerAdapter(
    createFakeDriver({ id: 'agy-acp', defaultScript: { autoSettle: false } }),
  );
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });
  const mcp = createMcpServer({
    layout,
    env,
    waitPollFallbackMs: 25,
    actor: { conversationId: 'conv-w4' },
  });

  let rpcId = 10;
  const bridgeApp: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'light' };
    },
    async callServerTool({ name, arguments: args }) {
      return await callMcpTool(mcp, ++rpcId, name, (args ?? {}) as Record<string, unknown>);
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    // 真实通过 V6 overseer_dispatch(keep: true) 启动 1 个真正在途（busy）持久 Worker
    const liveDispRes = await callMcpTool(mcp, 0, 'overseer_dispatch', {
      requestId: 'req-w4-live-busy-worker',
      projectPath: repoDir,
      title: '持久顾问 · 真正在途运行中',
      brief: '验证真正在途 busy 持久 Worker 卡渲染',
      profile: 'worker',
      purpose: 'consult',
      keep: true,
    });
    const liveBusyWorkerId = String(
      (liveDispRes.structuredContent?.['data'] as { workerId?: string } | undefined)?.workerId ?? '',
    );
    assert.ok(liveBusyWorkerId.startsWith('wrk-'), `必须成功启动持久 Worker：${JSON.stringify(liveDispRes)}`);

    const bootRes = await callMcpTool(mcp, 1, 'overseer_open_board', {});
    const bootData = bootRes.structuredContent?.['data'] as { activeWorkers?: unknown[] };
    assert.equal(bootData.activeWorkers?.length, 3, 'open_board 启动快照必须透出全部 3 个活跃持久 Worker');

    cleanup = await mountReactBoard({
      app: bridgeApp,
      doc: domEnv.doc,
      win: domEnv.win,
      root: domEnv.root,
    });
    bridgeApp.ontoolresult?.(bootRes);

    await waitForDomCondition(
      () =>
        Boolean(domEnv.root.querySelector(`[data-case-group="${liveBusyWorkerId}"]`)) &&
        Boolean(domEnv.root.querySelector('[data-case-group="wrk-persist-leased"]')) &&
        Boolean(domEnv.root.querySelector('[data-case-group="case-v6-room-verify"]')) &&
        Boolean(domEnv.root.querySelector('[data-case-group="case-v6-occ"]')),
      '初始渲染持久 Worker 卡与 V6 协作房间',
    );

    // 1a. 真正在途持久 Worker 卡：持久徽章 + 运行中徽章
    const liveBusyEl = domEnv.root.querySelector(`[data-case-group="${liveBusyWorkerId}"]`)!;
    assert.equal(liveBusyEl.getAttribute('data-worker-persistent'), 'true');
    assert.equal(liveBusyEl.getAttribute('data-worker-runtime-state'), 'busy');
    assert.ok(liveBusyEl.collectText().includes('持久 Worker'));
    assert.ok(liveBusyEl.collectText().includes('运行中'));

    // 1b. 借入持久 Worker 卡（recover() 后派生待核实 unresolved）：持久徽章 + 待核实徽章 + 租约芯片，且不吞并房内 Run
    const leasedWorkerEl = domEnv.root.querySelector('[data-case-group="wrk-persist-leased"]')!;
    assert.equal(leasedWorkerEl.getAttribute('data-worker-persistent'), 'true');
    assert.equal(leasedWorkerEl.getAttribute('data-worker-runtime-state'), 'unresolved');
    assert.ok(leasedWorkerEl.collectText().includes('持久 Worker'));
    assert.ok(leasedWorkerEl.collectText().includes('待核实'));
    assert.ok(leasedWorkerEl.collectText().includes('借入房间 case-v6-room-verify'));
    assert.equal(
      leasedWorkerEl.querySelector('[data-run-id="run-borrowed-live"]'),
      null,
      '借入房内 Run 不得在持久 Worker 卡重复分裂',
    );

    // 2. 房内 Run 归属母 Room .ov-case-group 聚合展示（recover 后落历史折叠条，展开后必在母 Room 内）
    const verifyRoomEl = domEnv.root.querySelector('[data-case-group="case-v6-room-verify"]')!;
    assert.ok(verifyRoomEl.collectText().includes('写审闭环'));
    const toggleVerifyRuns = verifyRoomEl.querySelector(
      'button[data-action="toggle-case-runs"][data-case-id="case-v6-room-verify"]',
    );
    if (toggleVerifyRuns) {
      toggleVerifyRuns.click();
      await flushReactDom(2);
    }
    assert.ok(
      verifyRoomEl.querySelector('[data-run-id="run-borrowed-live"]'),
      '借入房内 Run 必须归属母 Room 聚合展示',
    );

    // 3. 策略徽章（盲审 / 轮转 / 写审闭环）与 V5 历史标记，以及单发 keep:false 不嵌套
    const blindRoomEl = domEnv.root.querySelector('[data-case-group="case-v6-blind-gather"]')!;
    assert.ok(blindRoomEl.collectText().includes('盲审'));
    const occRoomEl = domEnv.root.querySelector('[data-case-group="case-v6-occ"]')!;
    assert.ok(occRoomEl.collectText().includes('轮转'));

    // 展开全部历史验证 V5 历史轻提示与 keep:false 单发独立 Run 卡
    const expandHistBtn = domEnv.root.querySelector('button[data-action="toggle-history"]');
    if (expandHistBtn) {
      expandHistBtn.click();
      await flushReactDom(2);
    }
    const legacyEl = domEnv.root.querySelector('[data-case-group="case-v5-legacy"]');
    assert.ok(legacyEl, '历史 V5 房间应渲染');
    assert.ok(legacyEl.querySelector('[data-legacy-v5="true"]'), '历史 V5 房间必须附带 V5 历史轻提示');
    assert.ok(
      domEnv.root.querySelector('article[data-run-id="run-oneshot-done"]'),
      'keep:false 单发应作为独立 Run 卡展示',
    );
    assert.equal(
      domEnv.root.querySelector('[data-case-group="wrk-oneshot-01"]'),
      null,
      'keep:false 单发绝不双层嵌套',
    );

    // 4. 点开 V6 Room 详情 -> 验证借入席位「借入 · wrk-persist-leased」按钮 -> 点击直达打开持久 Worker 详情
    verifyRoomEl.querySelector('article[data-case-id="case-v6-room-verify"]')!.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('button[data-action="jump-borrowed-worker"][data-worker-id="wrk-persist-leased"]')),
      'Room 详情渲染借入席位直达跳转按钮',
    );
    const jumpWorkerBtn = domEnv.root.querySelector(
      'button[data-action="jump-borrowed-worker"][data-worker-id="wrk-persist-leased"]',
    )!;
    assert.ok(jumpWorkerBtn.collectText().includes('借入 · wrk-persist-leased'));
    jumpWorkerBtn.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('[data-detail-case-id="wrk-persist-leased"]')),
      '点击借入席位芯片直达持久 Worker 详情',
    );
    const workerDetailText = domEnv.root.querySelector('[data-detail-case-id="wrk-persist-leased"]')!.collectText();
    assert.ok(workerDetailText.includes('持久（无预算池上限）'));
    assert.ok(workerDetailText.includes('借入房间 case-v6-room-verify'));

    // 5. 打开 Workers 抽屉 -> 验证双区展示（运行期持久 Worker 实例 + workers.json 配置槽位目录）与点选直达详情
    const workersDrawerBtn = domEnv.root.querySelector('button[data-action="toggle-drawer-workers"]')!;
    assert.ok(workersDrawerBtn.collectText().includes('持久 3'));
    workersDrawerBtn.click();
    await waitForDomCondition(
      () =>
        Boolean(domEnv.root.querySelector('[data-workers-section="runtime-instances"]')) &&
        Boolean(domEnv.root.querySelector('[data-workers-section="config-slots"]')),
      'Workers 抽屉双区渲染',
    );
    const runtimeSec = domEnv.root.querySelector('[data-workers-section="runtime-instances"]')!;
    assert.ok(runtimeSec.querySelector('[data-active-worker-id="wrk-persist-idle"]'));
    assert.ok(runtimeSec.querySelector('[data-active-worker-id="wrk-persist-leased"]'));
    const selectIdleBtn = runtimeSec.querySelector(
      'button[data-action="select-active-worker"][data-worker-id="wrk-persist-idle"]',
    )!;
    selectIdleBtn.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('[data-detail-case-id="wrk-persist-idle"]')),
      '从 Workers 抽屉点选运行期实例直达详情',
    );

    // 6. 点开占位房间验证 .ov-case-occupancy 红框完整展示未释放 unknown 与遗留写锁且零 <button>
    occRoomEl.querySelector('article[data-case-id="case-v6-occ"]')!.click();
    await waitForDomCondition(() => {
      const sec = domEnv.root.querySelector(
        '[data-detail-case-id="case-v6-occ"] section[data-occupancy-section="true"]',
      );
      if (!sec) return false;
      const text = sec.collectText();
      return text.includes('run-occ-unk') && text.includes('run-occ-writer');
    }, '占位房间详情加载完整并渲染 .ov-case-occupancy 红框（含 unknown 与遗留写锁）');
    const occSec = domEnv.root.querySelector('section[data-occupancy-section="true"]')!;
    assert.ok(occSec.collectText().includes('run-occ-unk'));
    assert.ok(occSec.collectText().includes('run-occ-writer'));
    assert.equal(occSec.querySelectorAll('button').length, 0, '.ov-case-occupancy 占位红框严禁放 <button>');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    domEnv.restoreGlobals();
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Wave 4 新增 Worker 批量聚合 O(1) 对照断言：N=1 vs N=10（含借入房间席位）查询数恒定且无逐 Worker 增长', async () => {
  const dir = makeTempDir('ovsr-v6-w4-batch-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  try {
    const insCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-batch', ?, ?, 'brief', NULL, 'conv-batch', ?, '[]', ?, NULL, 1, 1, ?, '{}', 0, 0, '2026-12-30T00:00:00.000Z', ?, NULL)`,
    );
    const insRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, ?, NULL, 'agy-acp', 'consult', 'read', 'sc-b', '{}', ?, '{}', NULL, NULL, NULL, ?, NULL, 'bound', NULL, NULL, ?, ?, ?, ?, ?)`,
    );

    const insertWorker = (idx: number, leasedRoomId?: string) => {
      const wid = `wrk-batch-${String(idx).padStart(2, '0')}`;
      const ts = `2026-12-30T00:01:${String(idx).padStart(2, '0')}.000Z`;
      insCase.run(
        wid,
        'single',
        repoDir,
        `批量持久 Worker ${idx}`,
        JSON.stringify({
          v6: {
            version: 6,
            kind: 'worker',
            keep: true,
            turnRetireOnClean: false,
            profile: 'worker',
            adapter: 'agy-acp',
            leasedCaseId: leasedRoomId ?? null,
            leasedMemberId: leasedRoomId ? 'adv-1' : null,
            participatedCaseIds: leasedRoomId ? [leasedRoomId] : [],
            retiredAt: null,
            retireReason: null,
          },
        }),
        'waiting',
        0,
        ts,
      );
      if (leasedRoomId) {
        insRun.run(
          `run-batch-inroom-${idx}`,
          leasedRoomId,
          'adv-1',
          JSON.stringify({ workerInstanceId: wid }),
          'running',
          ts,
          ts,
          ts,
          null,
          null,
        );
      } else if (idx % 2 === 0) {
        insRun.run(
          `run-batch-${idx}`,
          wid,
          'm1',
          JSON.stringify({ workerInstanceId: wid }),
          idx === 0 ? 'running' : 'unknown',
          ts,
          ts,
          ts,
          null,
          null,
        );
      }
    };

    const measureWorkerBatchQueries = () => {
      let count = 0;
      const countedDb = {
        exec(sql: string) {
          return rawDb.exec(sql);
        },
        prepare(sql: string) {
          if (sql.includes('workerInstanceId')) {
            count += 1;
          }
          return rawDb.prepare(sql);
        },
      };
      const board = listBoardRead(countedDb as unknown as Parameters<typeof listBoardRead>[0], {
        scope: 'all',
        limit: 30,
      });
      return { count, board };
    };

    // 先插入 1 个含借入房间的持久 Worker 测得 N=1 基线
    insCase.run(
      'case-batch-room',
      'consult',
      repoDir,
      '借入基准房间',
      JSON.stringify({ v6: { version: 6, kind: 'room', policy: 'gather', blind: false, nextInlineSlot: 2, rosterRevision: 1, removedMemberIds: [] } }),
      'running',
      4,
      '2026-12-30T00:02:00.000Z',
    );
    insertWorker(0, 'case-batch-room');
    const atOne = measureWorkerBatchQueries();
    assert.equal(atOne.board.activeWorkers.length, 1);
    assert.equal(atOne.board.activeWorkers[0]?.runtimeState, 'busy');
    assert.equal(atOne.board.activeWorkers[0]?.latestRunId, 'run-batch-inroom-0');

    // 再扩展至 10 个持久 Worker，验证 Wave 4 批量聚合 SQL 数量与 N=1 完全相等（严格 O(1)）
    for (let i = 1; i < 10; i += 1) {
      insertWorker(i);
    }
    const atTen = measureWorkerBatchQueries();
    assert.equal(atTen.board.activeWorkers.length, 10);
    assert.equal(
      atTen.board.cases.find((c) => c.caseId === 'wrk-batch-00')?.workerMeta?.runtimeState,
      'busy',
    );
    assert.equal(
      atTen.board.cases.find((c) => c.caseId === 'wrk-batch-02')?.workerMeta?.runtimeState,
      'unresolved',
    );
    assert.equal(
      atTen.board.cases.find((c) => c.caseId === 'wrk-batch-01')?.workerMeta?.runtimeState,
      'idle',
    );
    assert.equal(
      atTen.count,
      atOne.count,
      `Wave 4 新增 Worker 批量聚合 SQL 须严格 O(1)（N=1 为 ${atOne.count}，N=10 为 ${atTen.count}）`,
    );
    assert.ok(atTen.count >= 2 && atTen.count <= 3);
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
