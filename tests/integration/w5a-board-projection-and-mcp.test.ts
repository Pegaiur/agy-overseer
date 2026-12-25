// tests/integration/w5a-board-projection-and-mcp.test.ts — Wave 5A 看板投影、双游标、双重遮罩、resources/read、open_scene 与真实 submit_wait 集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { CANONICAL_TOOL_NAMES } from '@ovsr/protocol/tools';
import { createRuntimeLayout } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar, type OpenTargetRequest } from '@ovsr/sidecar';
import { MAX_BOARD_HTML_BYTES, SidecarLauncher, createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callTool(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): Promise<{
  readonly isError?: boolean;
  readonly structuredContent: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> };
  readonly content: readonly [{ type: 'text'; text: string }];
}> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  assert.ok(resp?.result, `工具 ${name} 期望 result，实际为 ${JSON.stringify(resp)}`);
  return resp.result as {
    readonly isError?: boolean;
    readonly structuredContent: { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> };
    readonly content: readonly [{ type: 'text'; text: string }];
  };
}

test('MCP initialize/tools/list/resources/list/resources/read 严格零 Sidecar 拉起与 10 MiB/空白/未知 URI 门禁', async () => {
  const dir = makeTempDir('ovsr-w5a-resources-');
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  let sidecarSpawns = 0;
  const fakeLauncher = new SidecarLauncher({
    layout,
    sidecarEntryPath: path.join(dir, 'never-spawn.mjs'),
    env,
    spawnSidecar: () => {
      sidecarSpawns += 1;
    },
  });
  const mcp = createMcpServer({ layout, launcher: fakeLauncher, env });

  try {
    // 1. initialize 声明 tools + resources 能力
    const initResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    const initResult = initResp?.result as { capabilities: { tools: unknown; resources: unknown } };
    assert.deepEqual(initResult.capabilities, { tools: {}, resources: {} });

    // 2. tools/list 无条件恒列 10 工具与精确 _meta
    const toolsResp = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (toolsResp?.result as { tools: Array<Record<string, unknown>> }).tools;
    assert.deepEqual(
      tools.map((t) => t['name']),
      [...CANONICAL_TOOL_NAMES],
    );
    const openBoardDef = tools.find((t) => t['name'] === 'overseer_open_board')!;
    const obMeta = openBoardDef['_meta'] as Record<string, unknown>;
    assert.deepEqual(obMeta['ui'], {
      resourceUri: 'ui://agy-overseer-next/board.html',
      visibility: ['model', 'app'],
    });
    assert.deepEqual(obMeta['com.google.antigravity/ui'], {
      entrypoints: [
        { type: 'global', title: 'Overseer' },
        { type: 'aux_pane', title: 'Overseer', hideFloatingComposer: true },
      ],
    });

    // 3. resources/list 唯一返回看板资源，零 Sidecar 拉起
    const resListResp = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    assert.deepEqual(resListResp?.result, {
      resources: [
        {
          uri: 'ui://agy-overseer-next/board.html',
          name: 'AGY Overseer',
          mimeType: 'text/html;profile=mcp-app',
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    });

    // 4. resources/read：未知 URI -> -32602；缺失文件 -> -32603；空白 -> -32603；>10 MiB -> -32603；合法 -> 返回内联 HTML
    const badUri = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'ui://agy-overseer/wrong.html' },
    });
    assert.equal(badUri?.error?.code, -32602);

    const missingFile = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: layout.identity.boardResourceUri },
    });
    assert.equal(missingFile?.error?.code, -32603);

    fs.mkdirSync(path.dirname(layout.boardHtmlPath), { recursive: true });
    fs.writeFileSync(layout.boardHtmlPath, '   \n\t  ', 'utf8');
    const blankFile = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: layout.identity.boardResourceUri },
    });
    assert.equal(blankFile?.error?.code, -32603);

    fs.writeFileSync(layout.boardHtmlPath, Buffer.alloc(MAX_BOARD_HTML_BYTES + 8, 0x61));
    const hugeFile = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'resources/read',
      params: { uri: layout.identity.boardResourceUri },
    });
    assert.equal(hugeFile?.error?.code, -32603);

    const validHtml = '<!doctype html><html><body><div id="overseer-root"></div></body></html>';
    fs.writeFileSync(layout.boardHtmlPath, validHtml, 'utf8');
    const okRead = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: layout.identity.boardResourceUri },
    });
    assert.deepEqual(okRead?.result, {
      contents: [
        {
          uri: layout.identity.boardResourceUri,
          mimeType: 'text/html;profile=mcp-app',
          text: validHtml,
        },
      ],
    });
    assert.equal(sidecarSpawns, 0, '列工具、读资源严禁拉起 Sidecar');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('双游标 board_list、盲审+临时线程双重遮罩、open_board、board_detail UTF-8 切片、open_scene 与真实 submit_wait 端到端', async () => {
  const dir = makeTempDir('ovsr-w5a-e2e-');
  const repoA = path.join(dir, 'repo-alpha');
  const repoB = path.join(dir, 'repo-beta');
  const wtValid = path.join(dir, 'wt-valid');
  const wtMissing = path.join(dir, 'wt-deleted-gone');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(wtValid, { recursive: true });

  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  // 1. 预置离线 SQLite 样本：覆盖双游标、多会话、盲审未公开、临时线程（含 starting 与嵌套 binding.threadId/sessionKey）、旧持久 single 误标纠正、worktree 与 UTF-8 多字节产物
  const seedStore = await openStore(layout.dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(layout.dbPath);
  try {
    // 写入多字节 UTF-8 报告与 diff 到授权归档目录 runs-v4/<runId>/
    const reportDir = path.join(layout.runsDir, 'run-normal-1');
    fs.mkdirSync(reportDir, { recursive: true });
    const utf8ReportPath = path.join(reportDir, 'report.md');
    const utf8DiffPath = path.join(reportDir, 'diff.patch');
    const multiByteReport = '中文多字节切片验证😀测试内容结束';
    fs.writeFileSync(utf8ReportPath, multiByteReport, 'utf8');
    fs.writeFileSync(utf8DiffPath, '--- a/x.ts\n+++ b/x.ts\n+ok\n', 'utf8');

    // 盲审未公开产物（绝不允许被读取！）
    const blindDir = path.join(layout.runsDir, 'run-blind-1');
    fs.mkdirSync(blindDir, { recursive: true });
    const blindReportPath = path.join(blindDir, 'report.md');
    fs.writeFileSync(blindReportPath, 'SECRET_BLIND_CONTENT_NEVER_READ', 'utf8');

    // Workspaces
    const insertWs = rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    insertWs.run('ws-a', `dir:${fold(repoA)}`, repoA, `dir:${fold(repoA)}`, 'direct', null, null, null, JSON.stringify({ worktreeCwd: repoA }), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    insertWs.run('ws-wt-missing', `git:${fold(wtMissing)}`, wtMissing, `git:${fold(repoB)}`, 'worktree', 'deadbeef', null, null, JSON.stringify({ worktreePath: wtMissing, sourceCheckoutRoot: repoB }), '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z');

    // Cases（覆盖多会话、多项目、状态分流与双游标）
    const insertCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertCase.run('case-normal', 'single', 'proj-alpha', repoA, 'Alpha 持久运行', 'normal brief', null, 'conv-1', '{}', JSON.stringify([{ id: 'm1', role: 'advisor', adapter: 'codex-gpt', sessionKey: 'codex-thread:secret_member_key', memoryKey: 'mem-secret' }]), 'closed', 'single_completed', 2, 1, 0, '{}', 0, 0, '2026-01-01T00:01:00.000Z', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z');
    insertCase.run('case-blind', 'consult', 'proj-alpha', repoA, '盲审进行中案例', 'blind brief', null, 'conv-1', '{"independentReview":true}', '[{"id":"r1","role":"reviewer","adapter":"agy-acp"}]', 'running', null, 1, 1, 1, '{}', 0, 1, '2026-01-01T00:02:00.000Z', '2026-01-01T00:04:00.000Z', null);
    insertCase.run('case-ephem', 'single', 'proj-beta', repoB, 'Beta 临时线程与缺失工作树', 'ephem brief', null, 'conv-2', '{"codexDefaultEphemeral":true}', '[{"id":"m1","role":"advisor","adapter":"codex-gpt"}]', 'waiting', 'paused', 1, 1, 0, '{}', 0, 0, '2026-01-01T00:03:00.000Z', '2026-01-01T00:03:00.000Z', null);
    rawDb.prepare(`UPDATE workspaces SET owner_case_id = 'case-ephem' WHERE id = 'ws-wt-missing'`).run();

    // 盲审未公开征询 Q 帖（independentReview: true，无对应 gather 广播）
    const solicitId = Number(
      rawDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
           VALUES ('case-blind', 1, 'question', 'host', '["r1"]', NULL, NULL, NULL, '{"independentReview":true,"question":"secret"}', NULL, '2026-01-01T00:02:01.000Z')`,
        )
        .run().lastInsertRowid,
    );

    const insertRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Run 1: 历史持久 single Codex 误标 sessionMode='ephemeral'（无 binding.ephemeral）-> 读边界纠正并保留持久 threadId 与现场
    insertRun.run('run-normal-1', 'case-normal', 1, null, 'm1', 'ws-a', 'codex-gpt', 'consult', 'read', 'sc-seed', '{"brief":"normal"}', '{"progress":100}', JSON.stringify({ sessionMode: 'ephemeral', threadId: 'thr_legacy_ok_1234' }), 'codex-thread:thr_legacy_ok_1234', null, 'turn-1', 'completed', null, 'bound', 'done', JSON.stringify({ preview: '预览摘要', reportPreview: '预览摘要', reportPath: utf8ReportPath, diffPath: utf8DiffPath, changed: ['a.ts'], evidence: [{ kind: 'before' }, { kind: 'after' }, { kind: 'after' }] }), '2026-01-01T00:01:01.000Z', '2026-01-01T00:01:02.000Z', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z');
    // Run 2: 盲审未公开 Run（即使 status=completed 也必须白名单屏蔽，且 canStop=false）
    insertRun.run('run-blind-1', 'case-blind', 1, solicitId, 'r1', 'ws-a', 'agy-acp', 'review', 'read', 'sc-seed', '{"brief":"SECRET_INPUT"}', '{"stage":"review","secretExec":"HIDE"}', '{"threadId":"thr_secret_blind_9999","secret":true}', 'codex-thread:thr_secret_blind_9999', 'mem-blind', 'turn-blind', 'completed', null, 'bound', 'SECRET_ACTIVITY', JSON.stringify({ preview: 'SECRET_PREVIEW', reportPreview: 'SECRET_REPORT_PREVIEW', reportPath: blindReportPath, changed: ['secret.ts'], evidence: [{ kind: 'before' }] }), '2026-01-01T00:02:02.000Z', '2026-01-01T00:02:03.000Z', '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z');
    // Run 3: 临时 Codex 轮（嵌套 binding.threadId 与 codex-thread: sessionKey 必须彻底清洗）
    insertRun.run('run-ephem-bound', 'case-ephem', 1, null, 'm1', 'ws-a', 'codex-gpt', 'consult', 'read', 'sc-seed', '{"ephemeral":true}', '{}', JSON.stringify({ ephemeral: true, sessionMode: 'ephemeral', threadId: 'thr_ephem_leak_1234', sessionKey: 'codex-thread:thr_ephem_leak_1234' }), 'codex-thread:thr_ephem_leak_1234', null, null, 'completed', null, 'bound', 'done ephem', '{"preview":"ephem ok"}', '2026-01-01T00:03:01.000Z', '2026-01-01T00:03:02.000Z', '2026-01-01T00:03:30.000Z', '2026-01-01T00:03:30.000Z', '2026-01-01T00:03:30.000Z');
    // Run 4: starting 尚未 bound 的临时轮（严禁亮现场，且活跃态 canStop=true）
    insertRun.run('run-ephem-starting', 'case-ephem', 1, null, 'm2', 'ws-a', 'codex-gpt', 'consult', 'read', 'sc-seed', '{"ephemeral":true}', '{}', '{}', null, null, null, 'starting', null, 'none', 'starting...', null, '2026-01-01T00:03:05.000Z', null, '2026-01-01T00:03:20.000Z', null, null);
    // Run 5: 关联缺失 worktree 的 agy-acp 运行（open_scene 严禁回退项目根）
    insertRun.run('run-wt-missing', 'case-ephem', 1, null, 'm3', 'ws-wt-missing', 'agy-acp', 'implement', 'write', 'sc-seed', '{"isolation":"worktree"}', '{}', JSON.stringify({ worktreePath: wtMissing }), null, null, null, 'completed', null, 'bound', 'done wt', '{"preview":"wt done"}', '2026-01-01T00:03:06.000Z', '2026-01-01T00:03:07.000Z', '2026-01-01T00:03:10.000Z', '2026-01-01T00:03:10.000Z', '2026-01-01T00:03:10.000Z');

    // 在 Sidecar 启动 recover() 之前，直接验证 Store 读侧对 starting 临时轮的实时投影（canStop=true 且禁亮现场）
    const preRecoverBoard = seedStore.listBoard({ limit: 10, runsDir: layout.runsDir });
    const preStarting = preRecoverBoard.runs.find((r) => r.runId === 'run-ephem-starting')!;
    assert.equal(preStarting.status, 'starting');
    assert.equal(preStarting.ephemeral, true);
    assert.equal(preStarting.canStop, true);
    assert.equal(preStarting.hasScene, false);
    assert.equal(preStarting.canOpenScene, false);
    // 同理验证活跃盲审 Run 保留 canStop=true 且零泄漏，以及 status='running' 同时筛两侧
    rawDb.prepare(`UPDATE runs SET status = 'running', ended_at = NULL, released_at = NULL WHERE id = 'run-blind-1'`).run();
    const preBlindBoard = seedStore.listBoard({ limit: 10, runsDir: layout.runsDir });
    const preBlind = preBlindBoard.runs.find((r) => r.runId === 'run-blind-1')!;
    assert.equal(preBlind.status, 'running');
    assert.equal(preBlind.hidden, true);
    assert.equal(preBlind.blindPending, true);
    assert.equal(preBlind.canStop, true);
    assert.equal(preBlind.activityText, '盲审进行中（齐卷广播前已屏蔽内容）');
    const preRunningOnly = seedStore.listBoard({ status: 'running', limit: 10, runsDir: layout.runsDir });
    assert.deepEqual(preRunningOnly.runs.map((r) => r.runId), ['run-blind-1']);
    assert.deepEqual(preRunningOnly.cases.map((c) => c.caseId), ['case-blind']);
    // 复原为静态终态/waiting，避免 Sidecar 启动 recoverOnStartup() 改写时间戳打乱分页顺序
    rawDb.prepare(`UPDATE runs SET status = 'completed', ended_at = '2026-01-01T00:04:00.000Z', released_at = '2026-01-01T00:04:00.000Z' WHERE id = 'run-blind-1'`).run();
    rawDb.prepare(`UPDATE runs SET status = 'cancelled', ended_at = '2026-01-01T00:03:20.000Z', released_at = '2026-01-01T00:03:20.000Z' WHERE id = 'run-ephem-starting'`).run();
    rawDb.prepare(`UPDATE cases SET state = 'waiting', reason = 'blind_review_pending' WHERE id = 'case-blind'`).run();
  } finally {
    rawDb.close();
    seedStore.close();
  }

  // 2. 启动 Sidecar（注入可观测 openTarget 执行器）+ MCP Server
  const openedTargets: OpenTargetRequest[] = [];
  let nextOpenShouldFail = false;
  const fakeDriver = createFakeDriver({
    id: 'fake',
    defaultScript: {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'sw ok', reportText: 'submit_wait done', endTurnReceived: true },
    },
  });
  const registry = new DriverRegistry().registerAdapter(fakeDriver);
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
    openTarget: async (req) => {
      openedTargets.push(req);
      if (nextOpenShouldFail) {
        return { opened: false, fallback: req.target };
      }
      return { opened: true };
    },
  });

  const mcp = createMcpServer({
    layout,
    env,
    waitPollFallbackMs: 25,
    actor: { conversationId: 'conv-1' },
  });

  try {
    // A. overseer_open_board：严格 {}、bootstrapOnly:true、nextCursor:null、不含 casesNextCursor、limit:3、双重遮罩
    const badOpen = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'overseer_open_board', arguments: { extra: 1 } },
    });
    assert.equal(badOpen?.error?.code, -32602);

    const openRes = await callTool(mcp, 11, 'overseer_open_board', {});
    assert.equal(openRes.structuredContent.ok, true);
    const openData = openRes.structuredContent.data!;
    assert.equal(openData['bootstrapOnly'], true);
    assert.equal(openData['nextCursor'], null);
    assert.equal('casesNextCursor' in openData, false, 'open_board 不得返回 casesNextCursor');
    assert.equal(openData['instanceId'], sidecar.runtime.instanceId);
    assert.equal(openData['conversationId'], 'conv-1');
    assert.equal(openData['totalRunCount'], 5);
    assert.equal(openData['totalCaseCount'], 3);
    assert.equal((openData['runs'] as unknown[]).length, 3);
    assert.equal((openData['cases'] as unknown[]).length, 3);
    assert.ok(openRes.content[0].text.includes('AGY Overseer 看板已打开'));

    // 校验 open_board 出口中盲审与临时轮遮罩（含 caseTemplate / 非盲审 caseTitle 与盲审强制 null）
    const openRuns = openData['runs'] as Array<Record<string, unknown>>;
    const obNormal = openRuns.find((r) => r['runId'] === 'run-normal-1')!;
    assert.equal(obNormal['caseTemplate'], 'single');
    assert.equal(obNormal['caseTitle'], 'Alpha 持久运行');
    assert.equal(obNormal['ephemeral'], undefined, '历史持久 single 误标必须被纠正');
    assert.equal(obNormal['threadId'], 'thr_legacy_ok_1234');
    assert.equal(obNormal['hasScene'], true);
    assert.equal(obNormal['canOpenScene'], true);
    assert.equal(obNormal['changedCount'], 1);
    assert.equal(obNormal['addedCount'], 0);
    assert.equal(obNormal['deletedCount'], 0);
    assert.equal(obNormal['beforeCount'], 1);
    assert.equal(obNormal['afterCount'], 2);
    // 列表不读磁盘产物大小（diffBytes=0，reportBytes 为预览 UTF-8 字节）
    assert.equal(obNormal['diffBytes'], 0);
    assert.equal(obNormal['reportBytes'], Buffer.byteLength('预览摘要', 'utf8'));

    const obBlind = openRuns.find((r) => r['runId'] === 'run-blind-1')!;
    assert.equal(obBlind['caseTemplate'], 'consult');
    assert.equal(obBlind['caseTitle'], null, '盲审隐藏 Run 严禁透出 caseTitle');
    assert.equal(obBlind['hidden'], true);
    assert.equal(obBlind['blindPending'], true);
    assert.equal(obBlind['visibilityReason'], 'blind_review_pending');
    assert.equal(obBlind['activityText'], '盲审进行中（齐卷广播前已屏蔽内容）');
    assert.deepEqual(obBlind['binding'], {});
    assert.deepEqual(obBlind['input'], {});
    assert.equal(obBlind['result'], null);
    assert.equal(obBlind['preview'], null);
    assert.equal(obBlind['reportPath'], null);
    assert.equal(obBlind['sessionKey'], null);
    assert.equal(obBlind['hasScene'], false);
    assert.equal(obBlind['canOpenScene'], false);
    assert.equal(obBlind['hasReport'], false);
    assert.equal(obBlind['hasDiff'], false);
    assert.equal(obBlind['beforeCount'], 0);
    assert.equal(obBlind['afterCount'], 0);
    assert.equal('threadId' in obBlind, false);
    assert.equal(obBlind['canStop'], false, 'completed 盲审 Run 仍被屏蔽且 canStop=false');

    const obEphem = openRuns.find((r) => r['runId'] === 'run-ephem-bound')!;
    assert.equal(obEphem['ephemeral'], true);
    assert.equal('threadId' in obEphem, false);
    assert.equal((obEphem['binding'] as Record<string, unknown>)['threadId'], undefined);
    assert.equal((obEphem['binding'] as Record<string, unknown>)['sessionKey'], undefined);
    assert.equal(obEphem['sessionKey'], null);
    assert.equal(obEphem['hasScene'], false);
    assert.equal(obEphem['canOpenScene'], false);

    // B. 双游标 overseer_board_list（独立分页、跨侧混用 STALE_CONTROL、改条件 STALE_CONTROL、坏游标 INVALID_INPUT、scope=conversation、projectPath、status 并集）
    const page1 = await callTool(mcp, 12, 'overseer_board_list', { limit: 2 });
    assert.equal(page1.structuredContent.ok, true);
    const p1 = page1.structuredContent.data!;
    assert.equal('instanceId' in p1, false, 'board_list 不得额外补顶层 instanceId');
    assert.equal(p1['conversationId'], 'conv-1');
    assert.equal(p1['totalRunCount'], 5);
    assert.equal(p1['totalCaseCount'], 3);
    assert.equal((p1['runs'] as unknown[]).length, 2);
    assert.equal((p1['cases'] as unknown[]).length, 2);
    assert.equal(typeof p1['nextCursor'], 'string');
    assert.equal(typeof p1['casesNextCursor'], 'string');

    // 使用不同 limit（limit 不参与 filterHash）续页成功
    const page2 = await callTool(mcp, 13, 'overseer_board_list', {
      limit: 3,
      cursor: p1['nextCursor'],
      casesCursor: p1['casesNextCursor'],
    });
    assert.equal(page2.structuredContent.ok, true);
    const p2 = page2.structuredContent.data!;
    const p2Runs = p2['runs'] as Array<Record<string, unknown>>;
    assert.equal(p2Runs.length, 3);
    // 验证 starting 临时轮同样无现场且标 ephemeral:true
    const startingEphem = p2Runs.find((r) => r['runId'] === 'run-ephem-starting')!;
    assert.equal(startingEphem['ephemeral'], true);
    assert.equal(startingEphem['hasScene'], false);
    assert.equal(startingEphem['canOpenScene'], false);
    // 验证缺失 worktree 列表仅标 unchecked / group:unknown 绝不伪造
    const listWt = p2Runs.find((r) => r['runId'] === 'run-wt-missing')!;
    assert.equal(listWt['worktreeState'], 'unchecked');
    assert.equal((listWt['worktreeRetentionItem'] as Record<string, unknown>)['group'], 'unknown');

    // 跨侧混用游标 -> STALE_CONTROL
    const crossSide = await callTool(mcp, 14, 'overseer_board_list', {
      cursor: p1['casesNextCursor'],
    });
    assert.equal(crossSide.isError, true);
    assert.equal(crossSide.structuredContent.error?.['code'], ERROR_CODES.STALE_CONTROL);

    // 更改筛选条件复用旧游标 -> STALE_CONTROL
    const staleFilter = await callTool(mcp, 15, 'overseer_board_list', {
      adapter: 'codex-gpt',
      cursor: p1['nextCursor'],
    });
    assert.equal(staleFilter.isError, true);
    assert.equal(staleFilter.structuredContent.error?.['code'], ERROR_CODES.STALE_CONTROL);

    // 损坏游标 -> INVALID_INPUT
    const badCursor = await callTool(mcp, 16, 'overseer_board_list', {
      cursor: 'not-valid-json-cursor!!!',
    });
    assert.equal(badCursor.isError, true);
    assert.equal(badCursor.structuredContent.error?.['code'], ERROR_CODES.INVALID_INPUT);

    // scope=conversation 使用 actor 会话 ID（输入禁传 conversationId）
    const rejectConvParam = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'overseer_board_list', arguments: { scope: 'conversation', conversationId: 'conv-2' } },
    });
    assert.equal(rejectConvParam?.error?.code, -32602);

    const convRes = await callTool(mcp, 18, 'overseer_board_list', { scope: 'conversation' });
    const convCases = convRes.structuredContent.data!['cases'] as Array<Record<string, unknown>>;
    assert.equal(convCases.every((c) => c['conversationId'] === 'conv-1'), true);
    assert.equal(convCases.length, 2);

    // projectPath 折叠路径过滤
    const pathRes = await callTool(mcp, 19, 'overseer_board_list', {
      projectPath: repoB.toUpperCase(),
    });
    const pathCases = pathRes.structuredContent.data!['cases'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      pathCases.map((c) => c['caseId']),
      ['case-ephem'],
    );

    // status 并集分流：waiting 仅筛 Case（Run 侧不受 waiting 约束），closed 仅筛 Case
    const waitStatusRes = await callTool(mcp, 20, 'overseer_board_list', { status: 'waiting' });
    const waitCases = waitStatusRes.structuredContent.data!['cases'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      waitCases.map((c) => c['caseId']),
      ['case-blind', 'case-ephem'],
    );
    const closedStatusRes = await callTool(mcp, 21, 'overseer_board_list', { status: 'closed' });
    const closedCases = closedStatusRes.structuredContent.data!['cases'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      closedCases.map((c) => c['caseId']),
      ['case-normal'],
    );

    // C. overseer_board_detail：Run 详情实读文件字节、UTF-8 码点对齐切片、盲审零读盘、Case 详情成员剥离与内嵌 runs 临时清洗、跨分支拒绝
    const runDetRes = await callTool(mcp, 22, 'overseer_board_detail', { runId: 'run-normal-1' });
    const runDet = runDetRes.structuredContent.data!;
    assert.equal(runDet['caseTemplate'], 'single');
    assert.equal(runDet['caseTitle'], 'Alpha 持久运行');
    assert.equal(runDet['reportBytes'], Buffer.byteLength('中文多字节切片验证😀测试内容结束', 'utf8'));
    assert.ok((runDet['diffBytes'] as number) > 0);
    assert.equal(runDet['projectRoot'], repoA);
    assert.equal(runDet['caseState'], 'closed');

    const blindRunDet = (await callTool(mcp, 221, 'overseer_board_detail', { runId: 'run-blind-1' }))
      .structuredContent.data!;
    assert.equal(blindRunDet['caseTemplate'], 'consult');
    assert.equal(blindRunDet['caseTitle'], null, '盲审 Run 详情亦必须强制置 caseTitle 为 null');

    // UTF-8 码点对齐切片（limit=7 落在多字节汉字/4 字节 emoji 边界绝不产生 U+FFFD）
    const slice1 = (await callTool(mcp, 23, 'overseer_board_detail', {
      runId: 'run-normal-1',
      artifactKind: 'report',
      offset: 0,
      limit: 7,
    })).structuredContent.data!;
    assert.equal(slice1['hasMore'], true);
    assert.equal((slice1['content'] as string).includes('\uFFFD'), false);
    let assembled = String(slice1['content']);
    let curOff = slice1['nextOffset'] as number | null;
    while (curOff !== null) {
      const nextSlice = (await callTool(mcp, 24, 'overseer_board_detail', {
        runId: 'run-normal-1',
        artifactKind: 'report',
        offset: curOff,
        limit: 7,
      })).structuredContent.data!;
      assert.equal((nextSlice['content'] as string).includes('\uFFFD'), false);
      assembled += String(nextSlice['content']);
      curOff = nextSlice['nextOffset'] as number | null;
    }
    assert.equal(assembled, '中文多字节切片验证😀测试内容结束');

    // 盲审产物零读盘拦截
    const blindSlice = (await callTool(mcp, 25, 'overseer_board_detail', {
      runId: 'run-blind-1',
      artifactKind: 'report',
    })).structuredContent.data!;
    assert.equal(blindSlice['hidden'], true);
    assert.equal(blindSlice['blindPending'], true);
    assert.equal(blindSlice['content'], null);
    assert.equal(blindSlice['totalBytes'], null);

    // 临时轮 board_detail({ runId }) 出口零泄漏
    const ephemRunDet = (await callTool(mcp, 251, 'overseer_board_detail', { runId: 'run-ephem-bound' }))
      .structuredContent.data!;
    assert.equal(ephemRunDet['ephemeral'], true);
    assert.equal('threadId' in ephemRunDet, false);
    assert.equal((ephemRunDet['binding'] as Record<string, unknown>)['threadId'], undefined);
    assert.equal((ephemRunDet['binding'] as Record<string, unknown>)['sessionKey'], undefined);
    assert.equal(ephemRunDet['sessionKey'], null);
    assert.equal(ephemRunDet['hasScene'], false);
    assert.equal(ephemRunDet['canOpenScene'], false);

    // Case 详情成员剥离 sessionKey/memoryKey + 内嵌 runs[] 临时轮清洗
    const normalCaseDet = (await callTool(mcp, 26, 'overseer_board_detail', { caseId: 'case-normal' }))
      .structuredContent.data!;
    const members = normalCaseDet['members'] as Array<Record<string, unknown>>;
    assert.equal('sessionKey' in members[0]!, false);
    assert.equal('memoryKey' in members[0]!, false);

    const ephemCaseDet = (await callTool(mcp, 27, 'overseer_board_detail', { caseId: 'case-ephem' }))
      .structuredContent.data!;
    const ephemCaseRuns = ephemCaseDet['runs'] as Array<Record<string, unknown>>;
    const embeddedEphem = ephemCaseRuns.find((r) => r['runId'] === 'run-ephem-bound')!;
    assert.equal(embeddedEphem['ephemeral'], true);
    assert.equal('threadId' in embeddedEphem, false);
    assert.equal((embeddedEphem['binding'] as Record<string, unknown>)['threadId'], undefined);
    assert.equal((embeddedEphem['binding'] as Record<string, unknown>)['sessionKey'], undefined);
    assert.equal(embeddedEphem['sessionKey'], null);

    // board_detail 跨分支与双 ID 拒绝
    for (const badArgs of [
      { runId: 'run-normal-1', caseId: 'case-normal' },
      {},
      { runId: 'run-normal-1', offset: 0 },
      { caseId: 'case-normal', artifactKind: 'report' },
      { runId: 'bad id\nwith space' },
    ]) {
      const r = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 28,
        method: 'tools/call',
        params: { name: 'overseer_board_detail', arguments: badArgs },
      });
      assert.equal(r?.error?.code, -32602, `非法 board_detail 应报 -32602：${JSON.stringify(badArgs)}`);
    }

    // D. overseer_open_scene：Codex URL 唤起、临时轮阻断、缺失 worktree 严禁回退项目根、打开失败业务 ok:true
    const sceneCodex = await callTool(mcp, 30, 'overseer_open_scene', { runId: 'run-normal-1' });
    assert.equal(sceneCodex.structuredContent.ok, true);
    assert.deepEqual(sceneCodex.structuredContent.data, {
      runId: 'run-normal-1',
      scene: {
        kind: 'codex_thread',
        opened: true,
        label: 'Codex 线程',
        copyId: 'thr_legacy_ok_1234',
      },
    });
    assert.equal(openedTargets[0]?.target, 'codex://threads/thr_legacy_ok_1234');

    const countBeforeBlocked = openedTargets.length;
    const sceneEphem = await callTool(mcp, 31, 'overseer_open_scene', { runId: 'run-ephem-bound' });
    assert.equal(sceneEphem.isError, true);
    assert.equal(sceneEphem.structuredContent.error?.['code'], ERROR_CODES.UNSUPPORTED);

    // 缺失 worktree 的 Run 与 Case 均严禁回退项目根
    const sceneWtRun = await callTool(mcp, 32, 'overseer_open_scene', { runId: 'run-wt-missing' });
    assert.equal(sceneWtRun.isError, true);
    assert.equal(sceneWtRun.structuredContent.error?.['code'], ERROR_CODES.NOT_FOUND);
    const sceneWtCase = await callTool(mcp, 33, 'overseer_open_scene', { caseId: 'case-ephem' });
    assert.equal(sceneWtCase.isError, true);
    assert.equal(sceneWtCase.structuredContent.error?.['code'], ERROR_CODES.NOT_FOUND);
    assert.equal(openedTargets.length, countBeforeBlocked, '阻断场景绝不得触发 openTarget');

    // 打开失败返业务 ok:true + opened:false
    nextOpenShouldFail = true;
    const sceneFailOk = await callTool(mcp, 34, 'overseer_open_scene', { caseId: 'case-normal' });
    assert.equal(sceneFailOk.structuredContent.ok, true);
    assert.equal((sceneFailOk.structuredContent.data!['scene'] as Record<string, unknown>)['opened'], false);
    nextOpenShouldFail = false;

    // E. 真实 overseer_submit_wait 端到端全链路收敛 + 外层普通 512 KiB 门禁绝不覆盖 submit_wait 保底回执 + Sidecar 拒 wait/submit_wait op
    const swRes = await callTool(mcp, 40, 'overseer_submit_wait', {
      requestId: 'req-w5a-real-sw-1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'real submit_wait e2e',
      projectPath: repoA,
      timeoutSec: 5,
    });
    assert.equal(swRes.structuredContent.ok, true);
    const swData = swRes.structuredContent.data!;
    assert.equal(swData['tool'], 'overseer_submit_wait');
    assert.equal(swData['mode'], 'any');
    assert.equal(swData['timedOut'], false);
    assert.equal((swData['items'] as Array<Record<string, unknown>>)[0]?.['state'], 'settled');
    const swReceipt = swData['receipt'] as Record<string, unknown>;
    assert.equal(swReceipt['requestId'], 'req-w5a-real-sw-1');
    assert.equal(typeof swReceipt['runId'], 'string');
    assert.equal(typeof swReceipt['caseId'], 'string');
    assert.equal(swReceipt['requestSegment'], 1);
    assert.equal(swReceipt['segment'], 1);

    // 极小预算下：普通工具触发 TOO_LARGE / next: "refresh"，而 submit_wait Step 4 保底回执绝不被外层门禁覆盖
    const tightMcp = createMcpServer({
      layout,
      env,
      waitPollFallbackMs: 25,
      maxNormalRpcBytes: 64,
      maxWaitRpcBytes: 64,
    });
    const gatedBoardList = await callTool(tightMcp, 41, 'overseer_board_list', { limit: 3 });
    assert.equal(gatedBoardList.isError, true);
    assert.equal(gatedBoardList.structuredContent.error?.['code'], ERROR_CODES.TOO_LARGE);
    assert.equal(gatedBoardList.structuredContent.error?.['next'], 'refresh');

    const fallbackSw = await callTool(tightMcp, 42, 'overseer_submit_wait', {
      requestId: 'req-w5a-real-sw-1',
      adapter: 'fake',
      purpose: 'consult',
      brief: 'real submit_wait e2e',
      projectPath: repoA,
      timeoutSec: 5,
    });
    assert.equal(fallbackSw.isError, undefined, '外层普通门禁绝不得覆盖 submit_wait Step 4 保底回执');
    assert.equal(fallbackSw.structuredContent.ok, true);
    assert.equal(fallbackSw.structuredContent.data!['truncated'], true);

    // Sidecar IPC 严禁注册 wait / submit_wait
    for (const forbiddenOp of ['wait', 'submit_wait']) {
      const ipcResp = await fetch(`http://127.0.0.1:${sidecar.runtime.port}/v1/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-overseer-instance-id': sidecar.runtime.instanceId,
          'x-ovsr-profile': 'next',
        },
        body: JSON.stringify({ op: forbiddenOp, input: {} }),
      });
      assert.equal(ipcResp.status, 501);
      const body = (await ipcResp.json()) as { ok: false; error: { code: string } };
      assert.equal(body.ok, false);
      assert.equal(body.error.code, ERROR_CODES.UNSUPPORTED);
    }
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
