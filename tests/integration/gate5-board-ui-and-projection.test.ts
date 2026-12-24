// tests/integration/gate5-board-ui-and-projection.test.ts — Gate 5 端到端闭环：真实 Sidecar -> MCP 10 工具 -> 真实 mountBoard、4 类出点、盲审/临时遮罩、wait superseded 与 13 字段错误透传

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES, SUGGESTED_ACTION_LABELS } from '@ovsr/protocol';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar, type OpenTargetRequest } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { mountBoard, type McpAppLike, type McpToolResultLike } from '@ovsr/ui';
import { createNonWorkerEnv } from '../support/test-env.ts';
import { MemDocument, MemWindow, findAll } from '../support/mem-dom.ts';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000, msg = '等待超时'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(msg);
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

test('Gate 5 端到端闭环：真实 Sidecar -> MCP -> mountBoard（盲审屏蔽、临时线程遮罩、4 类 data-exit-class、unresolvedRunIds 与 open_scene/stop）', async () => {
  const dir = makeTempDir('ovsr-gate5-int-');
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

  // 预置 4 类 data-exit-class + 未释放 unknown + 盲审未公开 + 临时线程
  const seed = await openStore(layout.dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(layout.dbPath);
  try {
    const fold = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    db.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES ('ws-main', ?, ?, ?, 'direct', NULL, NULL, NULL, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(`dir:${fold(repoDir)}`, repoDir, `dir:${fold(repoDir)}`);

    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-g5', ?, ?, 'brief', NULL, 'conv-g5', ?, ?, ?, ?, ?, ?, 2, '{}', 0, ?, '2026-01-01T00:00:00.000Z', ?, NULL)`,
    );
    insCase.run('case-conv', 'consult', repoDir, '已收敛协作', '{}', '[{"id":"m1","role":"advisor","adapter":"agy-acp"}]', 'waiting', 'consult_gathered', 2, 1, 0, '2026-01-01T00:05:00.000Z');
    insCase.run('case-ruling', 'review_loop', repoDir, '待裁决盲审协作', '{"independentReview":true}', '[{"id":"r1","role":"reviewer","adapter":"agy-acp"}]', 'waiting', 'blind_review_pending', 2, 1, 1, '2026-01-01T00:04:00.000Z');
    insCase.run('case-fault', 'single', repoDir, '异常阻断占位协作', '{}', '[{"id":"m1","role":"author","adapter":"codex-gpt"}]', 'waiting', 'handle_lost', 3, 2, 0, '2026-01-01T00:03:00.000Z');
    insCase.run('case-interrupted', 'salon', repoDir, '已中断协作', '{}', '[{"id":"m1","role":"peer","adapter":"agy-acp"}]', 'waiting', 'paused', 2, 1, 0, '2026-01-01T00:02:00.000Z');

    const insPost = db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, '2026-01-01T00:02:00.000Z')`,
    );
    // 4 类结构化 exit 写入各自当前段 control 帖（满足 CHECK: control 必带 request_id 与 receipt_json）
    insPost.run('case-conv', 1, 'control', 'host', null, null, 'req-seed-conv', JSON.stringify({ exit: { class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } } }), '{}');
    const solicitId = Number(
      insPost.run('case-ruling', 1, 'question', 'host', null, null, null, JSON.stringify({ independentReview: true, question: '请盲审' }), null).lastInsertRowid,
    );
    insPost.run('case-ruling', 1, 'control', 'host', null, null, 'req-seed-ruling', JSON.stringify({ exit: { class: 'needs_ruling', reason: 'blind_review_pending', anchor: { stage: 'review' } } }), '{}');
    insPost.run('case-fault', 2, 'control', 'host', null, null, 'req-seed-fault', JSON.stringify({ exit: { class: 'fault', reason: 'handle_lost', anchor: { stage: 'implement' } } }), '{}');
    insPost.run('case-interrupted', 1, 'control', 'host', null, null, 'req-seed-int', JSON.stringify({ exit: { class: 'interrupted', reason: 'paused', anchor: { stage: 'salon_turn' } } }), '{}');

    // 写入未公开盲审答卷帖与 Run（必须被 Store 与 UI 双重屏蔽）
    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, ?, ?, ?, 'ws-main', ?, ?, ?, 'sc-seed', ?, '{}', ?, ?, NULL, NULL, ?, ?, 'bound', ?, ?, '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:05.000Z', ?, ?, ?)`,
    );
    insRun.run('run-blind-g5', 'case-ruling', 1, solicitId, 'r1', 'agy-acp', 'review', 'read', '{"brief":"TOP_SECRET"}', '{}', null, 'completed', null, 'SECRET_ACTIVITY_TEXT', JSON.stringify({ preview: 'SECRET_BLIND_PREVIEW' }), '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z');
    insPost.run('case-ruling', 1, 'reply', 'r1', solicitId, 'run-blind-g5', null, JSON.stringify({ text: 'SECRET_BLIND_POST_BODY' }), null);

    // 写入未释放 unknown 占位 Run + 临时 Codex Run（禁止暴露 threadId 与亮现场）
    insRun.run('run-unk-1', 'case-fault', 2, null, 'm1', 'codex-gpt', 'implement', 'write', '{}', JSON.stringify({ threadId: 'thr_persist_123456' }), 'codex-thread:thr_persist_123456', 'unknown', 'handle_lost', 'lost', '{"preview":"partial"}', '2026-01-01T00:03:00.000Z', '2026-01-01T00:03:00.000Z', null);
    insRun.run('run-ephem-g5', 'case-conv', 1, null, 'm1', 'codex-gpt', 'consult', 'read', '{"ephemeral":true}', JSON.stringify({ ephemeral: true, threadId: 'thr_ephem_hidden_9999', sessionKey: 'codex-thread:thr_ephem_hidden_9999' }), 'codex-thread:thr_ephem_hidden_9999', 'completed', null, 'done', '{"preview":"ephem visible"}', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z', '2026-01-01T00:05:00.000Z');
    db.prepare(`UPDATE workspaces SET owner_case_id = 'case-fault', writer_run_id = 'run-unk-1' WHERE id = 'ws-main'`).run();
  } finally {
    db.close();
    seed.close();
  }

  const opened: OpenTargetRequest[] = [];
  const registry = new DriverRegistry().registerAdapter(createFakeDriver({ id: 'fake' }));
  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
    openTarget: async (req) => {
      opened.push(req);
      return { opened: true };
    },
  });
  const mcp = createMcpServer({
    layout,
    env,
    waitPollFallbackMs: 25,
    actor: { conversationId: 'conv-g5' },
  });

  let rpcId = 100;
  const calledTools: string[] = [];
  const bridgeApp: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', availableDisplayModes: ['inline', 'fullscreen'] };
    },
    async callServerTool({ name, arguments: args }) {
      calledTools.push(name);
      return await callMcpTool(mcp, ++rpcId, name, (args ?? {}) as Record<string, unknown>);
    },
  };

  const doc = new MemDocument();
  const win = new MemWindow(1200);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');
  let cleanup: (() => void) | undefined;

  try {
    // 1. 先经真实 MCP open_board 获取 bootstrap 并通过 mountBoard 挂载真实 UI
    const bootRes = await callMcpTool(mcp, 1, 'overseer_open_board', {});
    cleanup = await mountBoard({ app: bridgeApp, root, doc, win });
    bridgeApp.ontoolresult?.(bootRes);

    // 验证 UI 仅调用合法看板工具
    assert.equal(calledTools.includes('overseer_board_list'), true);

    // 验证 4 类 data-exit-class 卡片全部正确渲染
    for (const [cid, expectedClass] of [
      ['case-conv', 'converged'],
      ['case-ruling', 'needs_ruling'],
      ['case-fault', 'fault'],
      ['case-interrupted', 'interrupted'],
    ] as const) {
      const card = findAll(root, (el) => el.getAttribute('data-case-id') === cid)[0];
      assert.ok(card, `应渲染 Case 卡片 ${cid}`);
      assert.equal(card.getAttribute('data-exit-class'), expectedClass);
    }

    // 验证全屏文本绝不泄露盲审正文或临时线程 ID
    const initialText = root.collectText();
    assert.equal(initialText.includes('SECRET_BLIND_PREVIEW'), false);
    assert.equal(initialText.includes('SECRET_ACTIVITY_TEXT'), false);
    assert.equal(initialText.includes('thr_ephem_hidden_9999'), false);

    // 验证临时线程 Run 卡不亮现场按钮
    const ephemSceneBtns = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'open-scene-run' && el.getAttribute('data-run-id') === 'run-ephem-g5',
    );
    assert.equal(ephemSceneBtns.length, 0);

    // 2. 点击选中 case-ruling（盲审）验证详情时间线绝不泄露答卷正文，且内嵌 Run 携带精确 triggerPostId
    const selectRulingBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-case' && el.getAttribute('data-case-id') === 'case-ruling',
    )[0]!;
    selectRulingBtn.click();
    await waitUntil(() => calledTools.includes('overseer_board_detail'), 5_000, '等待选中 case-ruling 详情加载超时');
    assert.equal(root.collectText().includes('SECRET_BLIND_POST_BODY'), false);
    const rulingDetailResp = await callMcpTool(mcp, 48, 'overseer_board_detail', { caseId: 'case-ruling' });
    const rulingEmbeddedRuns = (rulingDetailResp.structuredContent?.['data'] as { runs: Array<Record<string, unknown>> }).runs;
    assert.equal(typeof rulingEmbeddedRuns[0]?.['triggerPostId'], 'number', 'board_detail({caseId}).runs[] 必须携带 triggerPostId');

    // 3. 点击选中 case-fault 验证 unresolvedRunIds、建议动作中文徽章与 .ov-case-occupancy 独立占位区
    const selectFaultBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-case' && el.getAttribute('data-case-id') === 'case-fault',
    )[0]!;
    selectFaultBtn.click();
    await waitUntil(() => root.collectText().includes('未停稳占位 1 项'), 5_000, '等待 case-fault 占位区渲染超时');
    const faultText = root.collectText();
    assert.ok(faultText.includes('未停稳占位 1 项'));
    assert.ok(faultText.includes('run-unk-1'));
    assert.ok(faultText.includes(SUGGESTED_ACTION_LABELS.release));
    assert.ok(findAll(root, (el) => el.getAttribute('data-occupancy-section') === 'true').length >= 1);

    // 4. 点击打开现场（case-conv）验证真实打通 MCP overseer_open_scene -> Sidecar openTarget
    const sceneBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'open-scene-case' && el.getAttribute('data-case-id') === 'case-conv',
    )[0]!;
    sceneBtn.click();
    await waitUntil(() => opened.length === 1, 5_000, '等待打开现场回调超时');
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.kind, 'workspace');

    // 4b. 点击停止协作（case-interrupted）验证真实 UI -> MCP overseer_stop -> Sidecar 完整停止闭环
    const stopCaseBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'stop-case' && el.getAttribute('data-case-id') === 'case-interrupted',
    )[0]!;
    stopCaseBtn.click();
    await waitUntil(
      () => calledTools.includes('overseer_stop') && root.collectText().includes('已提交停止协作：case-interrupted'),
      5_000,
      '等待停止协作回执渲染超时',
    );
    assert.equal(calledTools.includes('overseer_stop'), true, 'UI 停止操作必须真实调用 MCP overseer_stop');
    assert.ok(root.collectText().includes('已提交停止协作：case-interrupted'));

    // 5. 验证 overseer_wait 旧段 superseded 不串入新段 exit（case-fault 当前 segment=2，查询 .s1 必返 superseded 且无新段 exit）
    const waitOldSeg = await callMcpTool(mcp, 50, 'overseer_wait', {
      targets: [{ kind: 'case', caseId: 'case-fault', waitId: 'case-fault.s1' }],
      mode: 'any',
      timeoutSec: 2,
    });
    const waitData = waitOldSeg.structuredContent?.['data'] as {
      items: Array<Record<string, unknown>>;
    };
    assert.equal(waitData.items[0]?.['state'], 'superseded');
    assert.equal(waitData.items[0]?.['exit'], undefined, 'superseded 旧段绝不得串入新段 exit');

    // 6. 验证封闭 13 字段错误透传契约（仅允许 13 规范字段，严禁越界键，且透传 unresolvedRunIds/reason/next）
    const allowed13ErrorKeys = new Set([
      'code',
      'message',
      'next',
      'requestId',
      'reason',
      'projectId',
      'checkoutRoot',
      'accepted',
      'candidates',
      'conflictingRunIds',
      'alternatives',
      'suggestedActions',
      'unresolvedRunIds',
    ]);
    const errRes = await callMcpTool(mcp, 51, 'overseer_board_detail', { runId: 'run-missing-404' });
    assert.equal(errRes.isError, true);
    const errObj = errRes.structuredContent?.['error'] as Record<string, unknown>;
    assert.equal(errObj['code'], ERROR_CODES.NOT_FOUND);
    assert.equal(typeof errObj['message'], 'string');
    assert.equal(typeof errObj['next'], 'string');
    assert.equal(errObj['reason'], 'run_not_found');
    assert.deepEqual(
      Object.keys(errObj).filter((k) => !allowed13ErrorKeys.has(k)),
      [],
      '错误对象严禁出现 13 封闭字段外的越界键',
    );

    const unresolvedErrRes = await callMcpTool(mcp, 52, 'overseer_case', {
      action: 'resume',
      requestId: 'req-g5-resume-blocked',
      caseId: 'case-fault',
      expectedRevision: 3,
      next: 'continue',
    });
    assert.equal(unresolvedErrRes.isError, true);
    const unresolvedErr = unresolvedErrRes.structuredContent?.['error'] as Record<string, unknown>;
    assert.equal(unresolvedErr['code'], ERROR_CODES.STALE_CONTROL);
    assert.equal(unresolvedErr['reason'], 'unresolved_runs');
    assert.deepEqual(unresolvedErr['unresolvedRunIds'], ['run-unk-1']);
    assert.deepEqual(
      Object.keys(unresolvedErr).filter((k) => !allowed13ErrorKeys.has(k)),
      [],
      'STALE_CONTROL 错误对象严禁出现 13 封闭字段外的越界键',
    );
  } finally {
    cleanup?.();
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
