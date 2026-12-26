// tests/integration/w5b-board-list-summary.test.ts — Wave 2A 看板全局计数、未释放 unknown 严格口径、hasConversationContext 独立性与 workerWarnings 清除闭环集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BoardListPayload } from '@ovsr/protocol/ui';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import {
  createInitialBoardState,
  getBoardViewSnapshot,
  mergeBoardSnapshot,
} from '../../packages/ui/src/state-store.ts';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function callToolData(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  assert.ok(resp?.result, `工具 ${name} 期望返回 result，实得：${JSON.stringify(resp)}`);
  const res = resp.result as {
    readonly isError?: boolean;
    readonly structuredContent: { readonly ok: boolean; readonly data?: Record<string, unknown> };
  };
  assert.equal(res.isError, undefined, `工具 ${name} 不应报错：${JSON.stringify(res)}`);
  assert.equal(res.structuredContent.ok, true);
  return res.structuredContent.data!;
}

test('board_list 全局计数独立于分页与 status 筛选、strict unresolvedUnknownCount（不含已 release）、hasConversationContext 独立性与 workerWarnings 清除闭环', async () => {
  const dir = makeTempDir('ovsr-w5b-summary-');
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  // 1. 预置覆盖全部状态与过滤组合的 SQLite 样本
  const seed = await openStore(layout.dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(layout.dbPath);
  try {
    const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    const insWs = db.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'direct', NULL, NULL, NULL, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    insWs.run('ws-a', `dir:${fold(repoA)}`, repoA, `dir:${fold(repoA)}`);
    insWs.run('ws-b', `dir:${fold(repoB)}`, repoB, `dir:${fold(repoB)}`);

    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, 'single', ?, ?, ?, 'brief', NULL, ?, '{}', '[{"id":"m1","role":"advisor","adapter":"agy-acp"}]', ?, ?, 2, 1, 0, '{}', 0, 0, '2026-01-01T00:00:00.000Z', ?, ?)`,
    );
    // conv-1 / proj-a: 1 waiting, 1 closed
    insCase.run('case-a-wait', 'proj-a', repoA, 'A 等待中', 'conv-1', 'waiting', 'ask_human', '2026-01-01T00:06:00.000Z', null);
    insCase.run('case-a-closed', 'proj-a', repoA, 'A 已结案', 'conv-1', 'closed', 'single_completed', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z');
    // conv-2 / proj-b: 1 waiting, 1 running（先写 waiting 避开启动 recover()，待会儿直接用 Store 单测也核验 running）
    insCase.run('case-b-wait', 'proj-b', repoB, 'B 等待中', 'conv-2', 'waiting', 'paused', '2026-01-01T00:04:00.000Z', null);

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, 'm1', ?, ?, 'implement', 'write', 'sc-seed', ?, '{}', ?, NULL, NULL, NULL, ?, ?, 'bound', 'act', '{"preview":"ok"}', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:05.000Z', ?, ?, ?)`,
    );
    // 未释放 unknown（proj-a / conv-1 / agy-acp）-> 必须计入 unresolvedUnknownCount
    insRun.run('run-unk-open-a', 'case-a-wait', 'ws-a', 'agy-acp', '{}', '{}', 'unknown', 'handle_lost', '2026-01-01T00:06:00.000Z', '2026-01-01T00:06:00.000Z', null);
    // 已 release 的历史 unknown（proj-a / conv-1 / agy-acp）-> 绝不计入 unresolvedUnknownCount！
    insRun.run('run-unk-released-a', 'case-a-closed', 'ws-a', 'agy-acp', '{}', '{}', 'unknown', 'handle_lost', '2026-01-01T00:05:30.000Z', '2026-01-01T00:05:30.000Z', '2026-01-01T00:05:40.000Z');
    // 已完成 Run（proj-a / conv-1 / agy-acp）
    insRun.run('run-done-a', 'case-a-closed', 'ws-a', 'agy-acp', '{}', '{}', 'completed', null, '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z');
    // 未释放 unknown（proj-b / conv-2 / codex-gpt，含持久 threadId）-> 计入全局与 codex-gpt/proj-b/threadId
    insRun.run('run-unk-open-b', 'case-b-wait', 'ws-b', 'codex-gpt', '{"ephemeral":false}', JSON.stringify({ ephemeral: false, threadId: 'thr_keep_unk_1' }), 'unknown', 'handle_lost', '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z', null);
    // 临时 Codex 未释放 unknown -> 按 threadId 筛选时不得计入（临时轮不按 threadId 暴露）
    insRun.run('run-unk-ephem-b', 'case-b-wait', 'ws-b', 'codex-gpt', '{"ephemeral":true}', JSON.stringify({ ephemeral: true, threadId: 'thr_keep_unk_1' }), 'unknown', 'handle_lost', '2026-01-01T00:03:00.000Z', '2026-01-01T00:03:00.000Z', null);

    // 1a. 在 Sidecar 启动前直接校验活跃运行（starting/running/stopping）与 running Case 在 Store 层的精确计数
    insCase.run('case-live-tmp', 'proj-a', repoA, 'A 运行中', 'conv-1', 'running', null, '2026-01-01T00:07:00.000Z', null);
    insRun.run('run-live-1', 'case-live-tmp', 'ws-a', 'agy-acp', '{}', '{}', 'starting', null, '2026-01-01T00:07:01.000Z', null, null);
    insRun.run('run-live-2', 'case-live-tmp', 'ws-a', 'codex-gpt', '{"ephemeral":false}', JSON.stringify({ ephemeral: false, threadId: 'thr_keep_unk_1' }), 'running', null, '2026-01-01T00:07:02.000Z', null, null);
    insRun.run('run-live-3', 'case-live-tmp', 'ws-b', 'hermes-acp', '{}', '{}', 'stopping', null, '2026-01-01T00:07:03.000Z', null, null);

    // limit=1 且 status='completed'：分页与状态筛选均不得影响 4 项全局计数，且 totalRunCount/totalCaseCount 严格对齐同筛选口径
    const preAll = seed.listBoard({ limit: 1, status: 'completed', runsDir: layout.runsDir });
    assert.equal(preAll.runs.length, 1);
    assert.equal(preAll.runs[0]!.runId, 'run-done-a');
    assert.equal(preAll.totalRunCount, 1, 'status=completed 仅匹配 1 条已完成 Run');
    assert.equal(preAll.totalCaseCount, 4, 'Case 侧不受 Run 专属 status=completed 过滤，应计全部 4 条 Case');
    assert.equal(preAll.activeRunCount, 3, 'starting+running+stopping 应共 3 条');
    assert.equal(preAll.activeCaseCount, 1, 'running Case 应为 1 条');
    assert.equal(preAll.waitingCaseCount, 2, 'waiting Case 应为 2 条（不受 status=completed 归零）');
    assert.equal(preAll.unresolvedUnknownCount, 3, '仅计未释放 unknown，绝不计入 run-unk-released-a');

    // 预置盲审隐藏 Run 绑定同 threadId，验证按 threadId 筛选时 totalRunCount 严禁产生盲审/临时轮侧信道泄漏
    insCase.run('case-blind-thr', 'proj-b', repoB, 'B 盲审线程', 'conv-2', 'waiting', 'blind_review_pending', '2026-01-01T00:08:00.000Z', null);
    const blindThrSolicitId = Number(
      db
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
           VALUES ('case-blind-thr', 1, 'question', 'host', '["m1"]', NULL, NULL, NULL, '{"independentReview":true,"question":"secret"}', NULL, '2026-01-01T00:08:01.000Z')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES ('run-blind-thr', 'case-blind-thr', 1, ?, 'm1', 'ws-b', 'codex-gpt', 'review', 'read', 'sc-seed', '{"ephemeral":false}', '{}', ?, NULL, NULL, NULL, 'completed', NULL, 'bound', 'act', '{"preview":"secret"}', '2026-01-01T00:08:02.000Z', '2026-01-01T00:08:02.000Z', '2026-01-01T00:08:03.000Z', '2026-01-01T00:08:03.000Z', '2026-01-01T00:08:03.000Z')`,
    ).run(blindThrSolicitId, JSON.stringify({ ephemeral: false, threadId: 'thr_keep_unk_1' }));

    // 按 threadId 筛选时：仅统计非临时且非盲审隐藏的匹配 Run（排除临时 run-unk-ephem-b 与盲审 run-blind-thr）
    const preThread = seed.listBoard({ threadId: 'thr_keep_unk_1', status: 'completed', runsDir: layout.runsDir });
    assert.equal(preThread.activeRunCount, 1);
    assert.equal(preThread.unresolvedUnknownCount, 1);
    assert.equal(preThread.totalRunCount, 0, 'threadId+completed 必须排除盲审隐藏的 run-blind-thr 防止侧信道泄漏');
    const preThreadAll = seed.listBoard({ threadId: 'thr_keep_unk_1', runsDir: layout.runsDir });
    assert.equal(preThreadAll.totalRunCount, 2, 'threadId 仅计非盲审且非临时的 run-live-2 与 run-unk-open-b');

    // 清理临时活跃与盲审测试行以免影响下方 Sidecar 测试基线
    db.prepare(`DELETE FROM runs WHERE id IN ('run-live-1', 'run-live-2', 'run-live-3', 'run-blind-thr')`).run();
    db.prepare(`DELETE FROM posts WHERE case_id = 'case-blind-thr'`).run();
    db.prepare(`DELETE FROM cases WHERE id IN ('case-live-tmp', 'case-blind-thr')`).run();
  } finally {
    db.close();
    seed.close();
  }

  // 2. 启动真实 Sidecar（使用独立 workers.json 路径以便验证损坏->修复清除闭环）
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createFakeDriver({ id: 'agy-acp' }))
    .registerAdapter(createFakeDriver({ id: 'codex-gpt' }))
    .registerAdapter(createFakeDriver({ id: 'hermes-acp' }));

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  const mcpWithConv = createMcpServer({
    layout,
    env,
    actor: { conversationId: 'conv-1' },
  });
  const mcpNoConv = createMcpServer({
    layout,
    env,
  });
  const mcpBlankConv = createMcpServer({
    layout,
    env,
    actor: { conversationId: '   ' },
  });

  try {
    // A. scope='all' + status='completed' + limit=1：验证 4 项计数精确、不计已 release unknown、且 hasConversationContext 独立于 scope
    const allCompleted = await callToolData(mcpWithConv, 1, 'overseer_board_list', {
      scope: 'all',
      status: 'completed',
      limit: 1,
    });
    assert.equal((allCompleted['runs'] as unknown[]).length, 1);
    assert.equal(allCompleted['conversationId'], 'conv-1');
    assert.equal('instanceId' in allCompleted, false, 'board_list 严禁下发顶层 instanceId');
    assert.equal(allCompleted['totalRunCount'], 1);
    assert.equal(allCompleted['totalCaseCount'], 3);
    assert.equal(allCompleted['activeRunCount'], 0);
    assert.equal(allCompleted['activeCaseCount'], 0);
    assert.equal(allCompleted['waitingCaseCount'], 2, '筛选 completed 时 waitingCaseCount 不得归零');
    assert.equal(allCompleted['unresolvedUnknownCount'], 3, '绝不计入已 release 的 run-unk-released-a');
    assert.equal(allCompleted['hasConversationContext'], true, 'scope=all 且存在 conversationId 时必须为 true');
    assert.deepEqual(allCompleted['workerWarnings'], [], '无告警时必须显式下发空数组 []');

    // B. 无 conversationId 与空白 conversationId -> hasConversationContext === false 且 conversationId === null；
    //    Antigravity 实机 _meta 优先级提取（root -> conversation -> parent -> legacy）与非法控制字符/内部空白拒绝
    const noConvData = await callToolData(mcpNoConv, 2, 'overseer_board_list', { scope: 'all' });
    assert.equal(noConvData['hasConversationContext'], false);
    assert.equal(noConvData['conversationId'], null);
    const openNoConv = await callToolData(mcpNoConv, 3, 'overseer_open_board', {});
    assert.equal(openNoConv['hasConversationContext'], false);
    assert.equal(openNoConv['conversationId'], null);
    assert.equal(openNoConv['totalRunCount'], 5);
    assert.equal(openNoConv['totalCaseCount'], 3);
    assert.equal(openNoConv['unresolvedUnknownCount'], 3);
    assert.deepEqual(openNoConv['workerWarnings'], []);

    const blankConvData = await callToolData(mcpBlankConv, 4, 'overseer_board_list', { scope: 'all' });
    assert.equal(blankConvData['hasConversationContext'], false);
    assert.equal(blankConvData['conversationId'], null);

    const metaConvData = await callToolData(
      mcpNoConv,
      5,
      'overseer_board_list',
      { scope: 'all' },
      { conversationId: 'conv-meta-9', 'unknown.vendor/extra': { nested: true } },
    );
    assert.equal(metaConvData['hasConversationContext'], true);
    assert.equal(metaConvData['conversationId'], 'conv-meta-9');

    // Antigravity _meta 优先级：root_conversation_id > conversation_id > parent_conversation_id > conversationId
    const agyRootMeta = await callToolData(
      mcpNoConv,
      51,
      'overseer_board_list',
      { scope: 'all' },
      {
        'antigravity.google/root_conversation_id': '  11111111-2222-3333-4444-555555555555  ',
        'antigravity.google/conversation_id': '22222222-2222-3333-4444-555555555555',
        'antigravity.google/parent_conversation_id': '33333333-2222-3333-4444-555555555555',
        conversationId: 'conv-legacy',
        'antigravity.google/unrelated_key': 'ignore-me',
      },
    );
    assert.equal(agyRootMeta['conversationId'], '11111111-2222-3333-4444-555555555555');
    assert.equal(agyRootMeta['hasConversationContext'], true);

    const agyConvFallback = await callToolData(
      mcpNoConv,
      52,
      'overseer_open_board',
      {},
      {
        'antigravity.google/root_conversation_id': 'bad\ncontrol',
        'antigravity.google/conversation_id': 'conv-1',
        'antigravity.google/parent_conversation_id': 'conv-parent',
      },
    );
    assert.equal(agyConvFallback['conversationId'], 'conv-1');
    assert.equal(agyConvFallback['hasConversationContext'], true);

    const agyParentFallback = await callToolData(
      mcpNoConv,
      53,
      'overseer_board_list',
      { scope: 'all' },
      {
        'antigravity.google/root_conversation_id': '   ',
        'antigravity.google/conversation_id': 'has internal space',
        'antigravity.google/parent_conversation_id': 'conv-parent-ok',
      },
    );
    assert.equal(agyParentFallback['conversationId'], 'conv-parent-ok');
    assert.equal(agyParentFallback['hasConversationContext'], true);

    const agyAllInvalid = await callToolData(
      mcpNoConv,
      54,
      'overseer_board_list',
      { scope: 'all' },
      {
        'antigravity.google/root_conversation_id': 'a\x00b',
        'antigravity.google/conversation_id': 'bad id',
        'antigravity.google/parent_conversation_id': 'tab\tid',
        conversationId: 'newline\nid',
      },
    );
    assert.equal(agyAllInvalid['conversationId'], null);
    assert.equal(agyAllInvalid['hasConversationContext'], false);

    // B2. overseer_query(view='projects') 同 MCP 交替 _meta / baseActor 透传 callerConversationId（零串号、不动参数白名单）
    const projMetaA = await callToolData(
      mcpNoConv,
      55,
      'overseer_query',
      { view: 'projects' },
      { 'antigravity.google/root_conversation_id': '  conv-meta-A  ' },
    );
    assert.equal(projMetaA['callerConversationId'], 'conv-meta-A');

    const projMetaB = await callToolData(
      mcpNoConv,
      56,
      'overseer_query',
      { view: 'projects' },
      { 'antigravity.google/conversation_id': 'conv-meta-B' },
    );
    assert.equal(projMetaB['callerConversationId'], 'conv-meta-B');

    const projNoMeta = await callToolData(mcpNoConv, 57, 'overseer_query', { view: 'projects' });
    assert.equal(projNoMeta['callerConversationId'], null);

    const projInvalidMeta = await callToolData(
      mcpNoConv,
      58,
      'overseer_query',
      { view: 'projects' },
      {
        'antigravity.google/root_conversation_id': 'bad\nid',
        'antigravity.google/conversation_id': 'has space',
        conversationId: 'a\x00b',
      },
    );
    assert.equal(projInvalidMeta['callerConversationId'], null);

    // 合法 baseActor：无 _meta 与全非法 _meta 均安全回退 baseActor；合法 _meta 覆盖 baseActor；空白 baseActor 返 null 不抛错
    const projBaseDefault = await callToolData(mcpWithConv, 59, 'overseer_query', { view: 'projects' });
    assert.equal(projBaseDefault['callerConversationId'], 'conv-1');

    const projBaseFallbackInvalidMeta = await callToolData(
      mcpWithConv,
      60,
      'overseer_query',
      { view: 'projects' },
      { 'antigravity.google/conversation_id': 'invalid\tid', conversationId: 'bad space' },
    );
    assert.equal(projBaseFallbackInvalidMeta['callerConversationId'], 'conv-1');

    const projBaseOverride = await callToolData(
      mcpWithConv,
      61,
      'overseer_query',
      { view: 'projects' },
      { 'antigravity.google/conversation_id': 'conv-override' },
    );
    assert.equal(projBaseOverride['callerConversationId'], 'conv-override');

    const projBlankBase = await callToolData(mcpBlankConv, 62, 'overseer_query', { view: 'projects' });
    assert.equal(projBlankBase['callerConversationId'], null);

    // C. scope='conversation' / projectPath / adapter 过滤同步作用于计数与同筛选总数
    const convScoped = await callToolData(mcpWithConv, 6, 'overseer_board_list', {
      scope: 'conversation',
      status: 'closed',
    });
    assert.equal(convScoped['waitingCaseCount'], 1, 'conv-1 仅含 case-a-wait');
    assert.equal(convScoped['unresolvedUnknownCount'], 1, 'conv-1 仅含 run-unk-open-a，排除已 release 的 run-unk-released-a');
    assert.equal(convScoped['totalRunCount'], 3, 'conv-1 全部 3 条 Run（status=closed 仅筛 Case）');
    assert.equal(convScoped['totalCaseCount'], 1, 'conv-1 下 closed Case 仅 1 条');
    assert.equal(convScoped['hasConversationContext'], true);

    const pathScoped = await callToolData(mcpWithConv, 7, 'overseer_board_list', {
      projectPath: repoB,
      status: 'completed',
    });
    assert.equal(pathScoped['waitingCaseCount'], 1);
    assert.equal(pathScoped['unresolvedUnknownCount'], 2);
    assert.equal(pathScoped['totalRunCount'], 0, 'repoB 下无 completed Run');
    assert.equal(pathScoped['totalCaseCount'], 1, 'repoB 下含 1 条 Case');

    const adapterScoped = await callToolData(mcpWithConv, 8, 'overseer_board_list', {
      adapter: 'agy-acp',
      status: 'completed',
    });
    assert.equal(adapterScoped['unresolvedUnknownCount'], 1, '仅计 agy-acp 未释放 run-unk-open-a');
    assert.equal(adapterScoped['waitingCaseCount'], 2, 'Case 侧计数不受 Run 专属 adapter 筛选缩小');
    assert.equal(adapterScoped['totalRunCount'], 1, 'agy-acp + completed 仅匹配 run-done-a');
    assert.equal(adapterScoped['totalCaseCount'], 3);

    // D. workerWarnings 损坏 -> 修复清除闭环（Sidecar + MCP + UI state-merge & BoardViewSnapshot）
    const uiState = createInitialBoardState();
    fs.mkdirSync(path.dirname(layout.workersConfigPath), { recursive: true });
    fs.writeFileSync(layout.workersConfigPath, '{ broken json', 'utf8');

    const brokenList = await callToolData(mcpWithConv, 9, 'overseer_board_list', { scope: 'all' });
    assert.equal(brokenList['workersStatus'], 'fallback');
    assert.ok(
      Array.isArray(brokenList['workerWarnings']) &&
        (brokenList['workerWarnings'] as string[]).some((w) => w.includes('workers_config_invalid_json')),
    );
    mergeBoardSnapshot(uiState, brokenList as unknown as BoardListPayload, 'refresh');
    const snapBroken = getBoardViewSnapshot(uiState);
    assert.ok(snapBroken.workerWarnings.some((w) => w.includes('workers_config_invalid_json')));
    assert.equal(snapBroken.unresolvedUnknownCount, 3);
    assert.equal(snapBroken.waitingCaseCount, 2);
    assert.equal(snapBroken.hasConversationContext, true);

    // 修复 workers.json -> 下一次 board_list 必须显式下发 workerWarnings: []，且 UI 合并彻底清空旧告警
    fs.writeFileSync(
      layout.workersConfigPath,
      JSON.stringify({ schemaVersion: 2, revision: 2, slots: {} }),
      'utf8',
    );
    const repairedList = await callToolData(mcpWithConv, 10, 'overseer_board_list', { scope: 'all' });
    assert.equal(repairedList['workersStatus'], 'ok');
    assert.equal(Object.prototype.hasOwnProperty.call(repairedList, 'workerWarnings'), true);
    assert.deepEqual(repairedList['workerWarnings'], []);

    mergeBoardSnapshot(uiState, repairedList as unknown as BoardListPayload, 'refresh');
    const snapRepaired = getBoardViewSnapshot(uiState);
    assert.deepEqual(snapRepaired.workerWarnings, [], '修复 workers.json 后前端旧告警必须被彻底清空');
    assert.equal(snapRepaired.workersStatus, 'ok');

    // E. 兼容缺省旧后端回退：省略 workerWarnings 但 workersStatus='ok' 仍清空旧告警；省略计数/hasConversationContext 回退 null
    mergeBoardSnapshot(
      uiState,
      {
        runs: [],
        cases: [],
        workersStatus: 'fallback',
        workerWarnings: ['legacy_warn'],
      },
      'refresh',
    );
    assert.deepEqual(getBoardViewSnapshot(uiState).workerWarnings, ['legacy_warn']);

    mergeBoardSnapshot(
      uiState,
      {
        runs: [],
        cases: [],
        workersStatus: 'ok',
        // 模拟旧后端省略 workerWarnings、全局计数与 hasConversationContext
      },
      'refresh',
    );
    const snapLegacy = getBoardViewSnapshot(uiState);
    assert.deepEqual(snapLegacy.workerWarnings, [], '旧后端返回 workersStatus=ok 省略 workerWarnings 时亦须清空');
    assert.equal(snapLegacy.activeRunCount, null);
    assert.equal(snapLegacy.activeCaseCount, null);
    assert.equal(snapLegacy.waitingCaseCount, null);
    assert.equal(snapLegacy.unresolvedUnknownCount, null);
    assert.equal(snapLegacy.hasConversationContext, null);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
