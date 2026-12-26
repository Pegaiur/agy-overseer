// tests/integration/w5a-rework-regressions.test.ts — Wave 5A 评审返工回归：open_scene 无 Shell/真实 worktree/direct cwd、submit_wait actor/启动取消、UTF-8 起点对齐、旧 Q 隔离与页级批量可见性

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import {
  listBoardRead,
  openStore,
  queryBoardArtifactSliceRead,
  verifyLinkedWorktreeSync,
} from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import {
  buildDefaultOpenCommand,
  startSidecar,
  type OpenTargetRequest,
} from '@ovsr/sidecar';
import { SidecarLauncher, createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('open_scene 安全与真实性：Windows 零 cmd.exe、普通目录拒当 worktree 放行真实 worktree、direct 严禁读共享 lifecycle.worktreeCwd', async () => {
  // 1. Windows 默认打开命令彻底杜绝 cmd.exe /c start（含 & 和 % 路径安全）
  const winDirCmd = buildDefaultOpenCommand(
    { kind: 'workspace', target: 'D:\\R&D\\repo%TEMP%\\a&calc' },
    'win32',
  );
  assert.equal(winDirCmd.command, 'explorer.exe');
  assert.deepEqual(winDirCmd.args, ['D:\\R&D\\repo%TEMP%\\a&calc']);
  assert.equal(winDirCmd.command.toLowerCase().includes('cmd'), false);

  const winUrlCmd = buildDefaultOpenCommand(
    { kind: 'codex_thread', target: 'codex://threads/thr_valid_123456' },
    'win32',
  );
  assert.equal(winUrlCmd.command, 'rundll32.exe');
  assert.deepEqual(winUrlCmd.args, ['url.dll,FileProtocolHandler', 'codex://threads/thr_valid_123456']);

  // 2. 构造真实 Git 仓库 + 真实 linked worktree + 普通伪造目录 + 同仓双子目录 packages/ 与 tests/
  const dir = makeTempDir('ovsr-w5a-scene-rework-');
  const repoDir = path.join(dir, 'repo');
  const subPackages = path.join(repoDir, 'packages');
  const subTests = path.join(repoDir, 'tests');
  const fakePlainDir = path.join(dir, 'plain-not-worktree');
  const realWtDir = path.join(dir, 'real-wt');
  fs.mkdirSync(subPackages, { recursive: true });
  fs.mkdirSync(subTests, { recursive: true });
  fs.mkdirSync(fakePlainDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  execFileSync('git', ['worktree', 'add', '--detach', realWtDir, headCommit], {
    cwd: repoDir,
    stdio: 'ignore',
  });

  // 同步结构核验：普通目录绝不可标 available，真实 linked worktree 标 available
  const fakeCheck = verifyLinkedWorktreeSync(fakePlainDir, repoDir);
  assert.equal(fakeCheck.state, 'unchecked');
  assert.equal(fakeCheck.verifiedWorktreePath, null);
  const realCheck = verifyLinkedWorktreeSync(realWtDir, repoDir);
  assert.equal(realCheck.state, 'available');
  assert.equal(realCheck.verifiedWorktreePath, realpathSafe(realWtDir));

  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const seedStore = await openStore(layout.dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(layout.dbPath);
  try {
    const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    const insertWs = rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // 共享 direct 工作区 lifecycle.worktreeCwd 停留在先前任务的 packages/
    insertWs.run('ws-shared-direct', `git:${fold(repoDir)}`, repoDir, `git:${fold(repoDir)}`, 'direct', null, null, null, JSON.stringify({ worktreeCwd: subPackages }), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    insertWs.run('ws-fake-wt', `git:${fold(fakePlainDir)}`, fakePlainDir, `git:${fold(repoDir)}`, 'worktree', headCommit, null, null, JSON.stringify({ worktreePath: fakePlainDir, sourceCheckoutRoot: repoDir }), '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z');
    insertWs.run('ws-real-wt', `git:${fold(realWtDir)}`, realWtDir, `git:${fold(repoDir)}`, 'worktree', headCommit, null, null, JSON.stringify({ worktreePath: realWtDir, sourceCheckoutRoot: repoDir }), '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z');

    const insertCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Case direct 冻结坐标为 tests/
    insertCase.run('case-direct-tests', 'single', 'proj-1', repoDir, 'Direct Tests', 'b', null, 'conv-a', JSON.stringify({ caseCwd: subTests, caseCwdRel: 'tests' }), '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z');
    insertCase.run('case-fake-wt', 'single', 'proj-1', repoDir, 'Fake WT', 'b', null, 'conv-a', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:01.000Z');
    insertCase.run('case-real-wt', 'single', 'proj-1', repoDir, 'Real WT', 'b', null, 'conv-a', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:01:02.000Z', '2026-01-01T00:01:02.000Z', '2026-01-01T00:01:02.000Z');

    const insertRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Run A: binding.workspace.cwd = tests/，共享 ws.lifecycle.worktreeCwd = packages/
    insertRun.run('run-direct-binding', 'case-direct-tests', 1, null, 'm1', 'ws-shared-direct', 'agy-acp', 'consult', 'read', 'sc-1', '{"isolation":"direct"}', '{}', JSON.stringify({ workspace: { cwd: subTests } }), null, null, null, 'completed', null, 'bound', null, null, '2026-01-01T00:01:00.000Z', null, '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z');
    // Run B: 无 binding.cwd，依赖 Case 冻结 caseCwd = tests/
    insertRun.run('run-direct-case-cwd', 'case-direct-tests', 1, null, 'm2', 'ws-shared-direct', 'agy-acp', 'consult', 'read', 'sc-1', '{"isolation":"direct"}', '{}', '{}', null, null, null, 'completed', null, 'bound', null, null, '2026-01-01T00:01:01.000Z', null, '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:01.000Z');
    // Run C: 普通目录伪造 worktree -> 必须拒绝打开
    insertRun.run('run-fake-wt', 'case-fake-wt', 1, null, 'm1', 'ws-fake-wt', 'agy-acp', 'implement', 'write', 'sc-1', '{"isolation":"worktree"}', '{}', JSON.stringify({ worktreePath: fakePlainDir }), null, null, null, 'completed', null, 'bound', null, null, '2026-01-01T00:01:02.000Z', null, '2026-01-01T00:01:02.000Z', '2026-01-01T00:01:02.000Z', '2026-01-01T00:01:02.000Z');
    // Run D: 真实 linked worktree -> 通过复核并打开
    insertRun.run('run-real-wt', 'case-real-wt', 1, null, 'm1', 'ws-real-wt', 'agy-acp', 'implement', 'write', 'sc-1', '{"isolation":"worktree"}', '{}', JSON.stringify({ worktreePath: realWtDir }), null, null, null, 'completed', null, 'bound', null, null, '2026-01-01T00:01:03.000Z', null, '2026-01-01T00:01:03.000Z', '2026-01-01T00:01:03.000Z', '2026-01-01T00:01:03.000Z');
  } finally {
    rawDb.close();
    seedStore.close();
  }

  const opened: OpenTargetRequest[] = [];
  const fakeDriver = createFakeDriver({
    id: 'fake',
    defaultScript: {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'ok', reportText: 'done', endTurnReceived: true },
    },
  });
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: new DriverRegistry().registerAdapter(fakeDriver),
    env,
    openTarget: async (req) => {
      opened.push(req);
      return { opened: true };
    },
  });

  const mcp = createMcpServer({ layout, env, waitPollFallbackMs: 20 });
  try {
    // 1. 普通目录伪造 worktree：board_detail 标 unchecked，open_scene 拒绝且绝不调用 openTarget
    const fakeDet = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'overseer_board_detail', arguments: { runId: 'run-fake-wt' } },
    });
    const fakeDetData = (fakeDet?.result as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data;
    assert.equal(fakeDetData['worktreeState'], 'unchecked');

    const fakeScene = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'overseer_open_scene', arguments: { runId: 'run-fake-wt' } },
    });
    const fakeSceneRes = fakeScene?.result as { isError?: boolean; structuredContent: { error: { code: string } } };
    assert.equal(fakeSceneRes.isError, true);
    assert.equal(fakeSceneRes.structuredContent.error.code, ERROR_CODES.NOT_FOUND);
    assert.equal(opened.length, 0, '普通目录伪造 worktree 绝不得调用 openTarget');

    // 2. 真实 linked worktree 通过复核并打开
    const realScene = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'overseer_open_scene', arguments: { runId: 'run-real-wt' } },
    });
    assert.equal((realScene?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
    assert.equal(opened[0]?.kind, 'worktree');
    assert.equal(opened[0]?.target, realpathSafe(realWtDir));

    // 3. 非 Codex direct 运行严格使用本轮 binding.workspace.cwd / Case 冻结 caseCwd（tests/），绝不误开共享 packages/
    for (const [idx, runId] of ['run-direct-binding', 'run-direct-case-cwd'].entries()) {
      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 10 + idx,
        method: 'tools/call',
        params: { name: 'overseer_open_scene', arguments: { runId } },
      });
      assert.equal(opened[opened.length - 1]?.target, realpathSafe(subTests));
    }

    // 4. overseer_submit_wait 透传 _meta.conversationId -> 出现在 scope="conversation" 看板列表中
    const swResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        _meta: { conversationId: 'conv-sw-visible' },
        arguments: {
          requestId: 'req-sw-actor-1',
          adapter: 'fake',
          purpose: 'consult',
          brief: 'must appear in conversation scope',
          projectPath: repoDir,
          timeoutSec: 5,
        },
      },
    });
    const swData = (swResp?.result as { structuredContent: { ok: boolean; data: { receipt: { caseId: string } } } }).structuredContent;
    assert.equal(swData.ok, true);
    const createdCaseId = swData.data.receipt.caseId;

    const convListResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'overseer_board_list',
        _meta: { conversationId: 'conv-sw-visible' },
        arguments: { scope: 'conversation' },
      },
    });
    const convCases = (convListResp?.result as { structuredContent: { data: { cases: Array<{ caseId: string }> } } }).structuredContent.data.cases;
    assert.equal(
      convCases.some((c) => c.caseId === createdCaseId),
      true,
      'overseer_submit_wait 创建的 Case 必须带有 actor conversationId 并出现在 conversation 看板视图中',
    );

    // 5. 普通工具错误分支同样受 512 KiB 响应门禁约束
    const tightErrMcp = createMcpServer({ layout, env, maxNormalRpcBytes: 200 });
    const hugeNotFound = await tightErrMcp.handleMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'overseer_board_detail', arguments: { runId: `run-${'x'.repeat(200)}` } },
    });
    const errRes = hugeNotFound?.result as { isError: boolean; structuredContent: { error: { code: string; next: string } } };
    assert.equal(errRes.isError, true);
    assert.equal(errRes.structuredContent.error.code, ERROR_CODES.TOO_LARGE);
    assert.equal(errRes.structuredContent.error.next, 'refresh');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Store 回归：UTF-8 起点+终点码点对齐、旧 review_completed 严格绑定当前 Q、10 Case 页级批量可见性仅 2 条 SQL 与启动期取消零派发', async () => {
  // 1. UTF-8 起点落在多字节中间（offset: 1, limit: 4 on "中文😀"）绝不产生 U+FFFD
  const { DatabaseSync } = await import('node:sqlite');
  const store = await openStore(':memory:');
  store.close();
  const dir = makeTempDir('ovsr-w5a-store-rework-');
  const dbPath = path.join(dir, 'test.sqlite');
  const handle = await openStore(dbPath);
  const rawDb = new DatabaseSync(dbPath);

  try {
    const repoRoot = path.join(dir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const runDir = path.join(dir, 'runs', 'run-utf8');
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    fs.writeFileSync(reportPath, '中文😀', 'utf8');

    const insCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 样本 A：同段 Q1 已批准广播，但当前 Q3（current_q = q3Id）尚未广播 -> 绝不可借用 Q1 批准而投影 converged/review_approved！
    insCase.run('case-q-pin', 'review_loop', 'proj-1', repoRoot, 'Q Pin', 'b', null, null, '{}', '[]', 'waiting', 'review_completed', 2, 1, 0, '{}', 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', null);
    const q1Id = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at) VALUES ('case-q-pin', 1, 'question', 'host', '["r1"]', NULL, NULL, NULL, '{"independentReview":true}', NULL, '2026-01-01T00:00:01.000Z')`)
        .run().lastInsertRowid,
    );
    rawDb
      .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at) VALUES ('case-q-pin', 1, 'gather', 'host', NULL, ?, NULL, NULL, '{"replies":[{"action":"complete","outcome":"approve"}]}', NULL, '2026-01-01T00:00:02.000Z')`)
      .run(q1Id);
    const q3Id = Number(
      rawDb
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at) VALUES ('case-q-pin', 1, 'question', 'host', '["r1"]', NULL, NULL, NULL, '{"independentReview":true}', NULL, '2026-01-01T00:00:03.000Z')`)
        .run().lastInsertRowid,
    );
    rawDb.prepare(`UPDATE cases SET current_q = ? WHERE id = 'case-q-pin'`).run(q3Id);

    const qPinStatus = handle.queryCaseStatus('case-q-pin')!;
    // q3Id 尚无活跃 Run 且无回复 -> failed_incomplete（外部 blindReviewPending=false，Worker 仍独立隔离）
    assert.equal(qPinStatus.blindReviewPending, false);
    assert.equal(qPinStatus.blockingBlind.state, 'failed_incomplete');
    assert.equal(qPinStatus.blockingBlind.solicitPostId, q3Id);
    assert.equal(qPinStatus.exit?.class ?? qPinStatus.exit?.exitClass, 'needs_ruling', '当前 Q3 无广播时绝不可借用旧 Q1 批准投影 converged');
    assert.equal(qPinStatus.exit?.reason, 'review_unverified');

    // 样本 B：UTF-8 中间 offset 切片
    insRun.run('run-utf8', 'case-q-pin', 1, null, 'm1', null, 'agy-acp', 'consult', 'read', 'sc-1', '{}', '{}', '{}', null, null, null, 'completed', null, 'bound', null, JSON.stringify({ reportPath }), '2026-01-01T00:00:00.000Z', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    const slice = queryBoardArtifactSliceRead(rawDb as never, {
      runId: 'run-utf8',
      artifactKind: 'report',
      offset: 1,
      limit: 4,
      runsDir: path.join(dir, 'runs'),
    });
    assert.equal(slice.content?.includes('\uFFFD'), false, '起点落在续字节时绝不得产生 U+FFFD');
    assert.equal(slice.content, '文');
    assert.equal(slice.offset, 3);
    assert.equal(slice.nextOffset, 6);
    assert.equal(slice.hasMore, true);

    // 样本 C：10 个不同 Case 的一页 listBoard 批量可见性查询计数 <= 2 条（posts IN + runs IN）
    for (let i = 0; i < 10; i += 1) {
      insCase.run(`case-batch-${i}`, 'single', 'proj-batch', repoRoot, `Batch ${i}`, 'b', null, null, '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:00:00.000Z', `2026-01-01T00:0${i}:00.000Z`, `2026-01-01T00:0${i}:00.000Z`);
    }
    const visSqls: string[] = [];
    const countingDb = {
      exec: (sql: string) => rawDb.exec(sql),
      close: () => rawDb.close(),
      prepare: (sql: string) => {
        if (sql.includes('from_member, to_members_json') || sql.includes('trigger_post_id, member_id, status, input_json')) {
          visSqls.push(sql);
        }
        return rawDb.prepare(sql);
      },
    };
    const batchPage = listBoardRead(countingDb as never, { limit: 10 });
    assert.equal(batchPage.cases.length, 10);
    assert.equal(visSqls.length, 2, `10 个不同 Case 一页仅允许 2 条批量可见性 SQL，实测 ${visSqls.length} 条`);

    // 样本 C2（R2 回归）：file:/// URI projectPath 解码 + 共享 direct 检出下不同冻结子目录（packages/ 与 tests/）均可命中
    const subPkg = path.join(repoRoot, 'packages');
    const subTst = path.join(repoRoot, 'tests');
    fs.mkdirSync(subPkg, { recursive: true });
    fs.mkdirSync(subTst, { recursive: true });
    const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-shared-sub', ?, ?, ?, 'direct', NULL, NULL, NULL, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(`dir:${fold(repoRoot)}`, repoRoot, `dir:${fold(repoRoot)}`, JSON.stringify({ worktreeCwd: subPkg }));
    insCase.run('case-sub-pkg', 'single', 'proj-sub', repoRoot, 'Sub Pkg', 'b', null, null, JSON.stringify({ caseCwd: subPkg, caseCwdRel: 'packages' }), '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:20:00.000Z', '2026-01-01T00:20:00.000Z');
    insCase.run('case-sub-tst', 'single', 'proj-sub', repoRoot, 'Sub Tst', 'b', null, null, JSON.stringify({ caseCwd: subTst, caseCwdRel: 'tests' }), '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:21:00.000Z', '2026-01-01T00:21:00.000Z');

    const byFileUri = listBoardRead(rawDb as never, { projectPath: pathToFileURL(repoRoot).href, limit: 50 });
    assert.ok(byFileUri.cases.some((c) => c.caseId === 'case-sub-pkg'));
    assert.ok(byFileUri.cases.some((c) => c.caseId === 'case-sub-tst'));
    const bySubTests = listBoardRead(rawDb as never, { projectPath: subTst, limit: 50 });
    assert.ok(bySubTests.cases.some((c) => c.caseId === 'case-sub-tst'), '共享 direct 检出下的非首子目录 tests 必须命中');

    // 样本 D：Sidecar 启动期间取消 + 启动耗尽等待预算（timeoutSec=1）均零派发 + 超 2 MiB 响应返 TOO_LARGE/refresh
    const env = createNonWorkerEnv();
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: dir,
      pluginDataDir: path.join(dir, 'cancel-data'),
      tempDir: path.join(dir, 'cancel-tmp'),
      env,
    });
    let releaseEnsure!: () => void;
    let ensureGate = new Promise<void>((r) => {
      releaseEnsure = r;
    });
    let dispatchHits = 0;
    let sendHugeResponse = false;
    const http = await import('node:http');
    const mockSidecar = http.createServer((_req, res) => {
      if (sendHugeResponse) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            instanceId: 'sc-mock',
            profile: 'next',
            ipcMajor: 4,
            data: { blob: '汉'.repeat(800_000) }, // > 2 MiB UTF-8
          }),
        );
        return;
      }
      dispatchHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instanceId: 'sc-mock', profile: 'next', ipcMajor: 4, data: {} }));
    });
    await new Promise<void>((r) => mockSidecar.listen(0, '127.0.0.1', () => r()));
    const addr = mockSidecar.address() as { port: number };
    const slowLauncher = new SidecarLauncher({ layout, env });
    slowLauncher.ensureSidecar = async () => {
      await ensureGate;
      return {
        host: '127.0.0.1',
        port: addr.port,
        pid: process.pid,
        instanceId: 'sc-mock',
        ipcMajor: 4,
        profile: 'next',
        version: '0.1.0',
        startedAt: '2026-01-01T00:00:00.000Z',
      };
    };

    try {
      const cancelMcp = createMcpServer({ layout, launcher: slowLauncher, env });
      const callPromise = cancelMcp.handleMessage({
        jsonrpc: '2.0',
        id: 'req-cancel-startup',
        method: 'tools/call',
        params: {
          name: 'overseer_submit_wait',
          arguments: {
            requestId: 'req-never-send',
            brief: 'should be cancelled before send',
            projectPath: repoRoot,
            timeoutSec: 5,
          },
        },
      });
      await cancelMcp.handleMessage({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'req-cancel-startup' },
      });
      releaseEnsure();
      const resp = await callPromise;
      assert.equal(resp, null, '取消后必须抑制回包');
      assert.equal(dispatchHits, 0, 'Sidecar 启动期间已取消，绝不得继续发出 dispatch 写请求');

      // R2 回归：timeoutSec=1 且 Sidecar 启动耗时 1.1s 耗尽等待预算 -> 启动完成后严禁发出写请求
      ensureGate = new Promise<void>((r) => setTimeout(r, 1_100));
      const budgetResp = await cancelMcp.handleMessage({
        jsonrpc: '2.0',
        id: 'req-budget-startup',
        method: 'tools/call',
        params: {
          name: 'overseer_submit_wait',
          arguments: {
            requestId: 'req-budget-exhausted',
            brief: 'should not dispatch after timeout',
            projectPath: repoRoot,
            timeoutSec: 1,
          },
        },
      });
      assert.equal(dispatchHits, 0, '启动耗尽等待预算后绝不得发出 dispatch');
      const budgetErr = (budgetResp?.result as { isError: boolean; structuredContent: { error: { reason: string } } });
      assert.equal(budgetErr.isError, true);
      assert.equal(budgetErr.structuredContent.error.reason, 'budget_exhausted_before_submit');

      // R2 回归：超过 IPC 2 MiB 响应上限必须返 TOO_LARGE / next: "refresh"（绝不误报 SIDECAR_OFFLINE）
      ensureGate = Promise.resolve();
      sendHugeResponse = true;
      const hugeBoardResp = await cancelMcp.handleMessage({
        jsonrpc: '2.0',
        id: 'req-huge-ipc',
        method: 'tools/call',
        params: { name: 'overseer_board_list', arguments: { limit: 30 } },
      });
      const hugeErr = (hugeBoardResp?.result as { isError: boolean; structuredContent: { error: { code: string; next: string } } });
      assert.equal(hugeErr.isError, true);
      assert.equal(hugeErr.structuredContent.error.code, ERROR_CODES.TOO_LARGE);
      assert.equal(hugeErr.structuredContent.error.next, 'refresh');
    } finally {
      await new Promise<void>((r) => mockSidecar.close(() => r()));
    }
  } finally {
    rawDb.close();
    handle.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
