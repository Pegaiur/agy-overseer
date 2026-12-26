// tests/integration/board-exit-projection-and-stop-guard.test.ts — 真实 Store 看板投影 + React 19 mountReactBoard 端到端回归（停控门禁、中文主因/同态子因、已完成 preview、4 档排序与盲审零 reason 泄漏）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkspaceProbeResult } from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import type { McpAppLike, McpToolResultLike } from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import { loadReactUiRenderers } from '../support/ui-react-test-helpers.ts';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeWorkspace(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/').toLowerCase();
  return {
    cwd: root,
    checkoutRoot: root,
    checkoutKey: `dir:${norm}`,
    repoKey: `dir:${norm}`,
    cwdRel: '',
    gitState: 'non_git',
  };
}

test('端到端回归：真实 Store 投影 + React 19 mountReactBoard 验证零活跃禁停、中文主因·同态子因、已完成 preview、4 档排序与盲审零 reason 泄漏', async () => {
  const dir = makeTempDir('ovsr-board-clarity-e2e-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const convId = 'conv-clarity-e2e-01';

  const store = await openStore(dbPath);
  const ws = makeWorkspace(repoDir);

  // 1) 真实走 Store 写路径创建 single blocked Case（零活跃 waiting，含 triggerRunReason 与 diagnosticMessage 兜底）
  const blockedStarted = store.startCase({
    requestId: 'req-e2e-blocked',
    instanceId: 'sc-e2e',
    projectId: 'proj-e2e',
    projectRoot: repoDir,
    frozenCwd: repoDir,
    title: '异常阻断单任务（零活跃）',
    workspace: ws,
    brief: '执行写入受阻',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    conversationId: convId,
    canonicalIntent: JSON.stringify({ brief: '执行写入受阻', adapter: 'agy-acp' }),
    now: '2026-12-26T02:00:01.000Z',
  });
  store.markBeforeSend({
    runId: blockedStarted.runId,
    instanceId: 'sc-e2e',
    now: '2026-12-26T02:00:02.000Z',
  });
  store.commitRunSettlementAndAdvance({
    runId: blockedStarted.runId,
    instanceId: 'sc-e2e',
    status: 'blocked',
    reason: 'interaction_unavailable',
    result: { diagnosticMessage: '权限交互不可用：需人工确认写入' },
    now: '2026-12-26T02:00:10.000Z',
  });

  // 2) 补充同泳道：在途 running Case（含已完成 Run 携带泛化 activityText='执行完成' + 非空 preview）、静默 waiting/converged（更新更晚）及盲审失败 Case
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  let blindRunId = 'run-e2e-blind-fail';
  let doneRunId = 'run-e2e-done-preview';
  let activeCaseId = 'case-e2e-running';
  let quietCaseId = 'case-e2e-converged';
  let blindCaseId = 'case-e2e-blind';
  try {
    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-e2e', ?, ?, 'brief', NULL, ?, ?, '[]', ?, ?, 2, 1, 2, '{}', 0, ?, '2026-12-26T02:00:00.000Z', ?, NULL)`,
    );
    insCase.run(activeCaseId, 'review_loop', repoDir, '在途运行主案', convId, '{}', 'running', null, 0, '2026-12-26T02:01:00.000Z');
    insCase.run(quietCaseId, 'consult', repoDir, '静默已收敛协作', convId, '{}', 'waiting', 'consult_gathered', 0, '2026-12-26T02:05:00.000Z');
    insCase.run(blindCaseId, 'review_loop', repoDir, '盲审异常失败案', convId, '{"independentReview":true}', 'waiting', 'run_failed', 1, '2026-12-26T02:00:30.000Z');

    const insPost = db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, 1, ?, 'host', ?, NULL, NULL, ?, ?, ?, '2026-12-26T02:00:20.000Z')`,
    );
    insPost.run(
      quietCaseId,
      'control',
      null,
      'req-quiet-conv',
      JSON.stringify({ exit: { class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } } }),
      '{}',
    );
    const blindQId = Number(
      insPost.run(
        blindCaseId,
        'question',
        JSON.stringify(['reviewer-blind']),
        null,
        JSON.stringify({ independentReview: true, question: '请独立盲审' }),
        null,
      ).lastInsertRowid,
    );
    insPost.run(
      blindCaseId,
      'control',
      null,
      'req-blind-fail',
      JSON.stringify({
        exit: {
          class: 'fault',
          reason: 'run_failed',
          anchor: { stage: 'review', sourceRunId: blindRunId },
        },
      }),
      '{}',
    );

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, ?, ?, NULL, 'agy-acp', ?, 'read', 'sc-e2e', '{}', '{}', '{}', NULL, NULL, NULL, ?, ?, 'bound', ?, ?, '2026-12-26T02:00:05.000Z', '2026-12-26T02:00:06.000Z', ?, ?, ?)`,
    );
    // 已完成 Run：Store 终态 activity_text 为泛化「执行完成」，必须展示具体 preview
    insRun.run(
      doneRunId,
      activeCaseId,
      null,
      'author',
      'implement',
      'completed',
      'end_turn',
      '执行完成',
      JSON.stringify({ preview: '已完成停控谓词与中文原因改造，单测全绿' }),
      '2026-12-26T02:00:50.000Z',
      '2026-12-26T02:00:50.000Z',
      '2026-12-26T02:00:50.000Z',
    );
    insRun.run(
      'run-e2e-live-rev',
      activeCaseId,
      null,
      'reviewer',
      'review',
      'running',
      null,
      '正在独立复核变更…',
      '{}',
      '2026-12-26T02:01:00.000Z',
      null,
      null,
    );
    // 盲审隐藏失败 Run（携带敏感 reason 与 diagnosticMessage）
    insRun.run(
      blindRunId,
      blindCaseId,
      blindQId,
      'reviewer-blind',
      'review',
      'failed',
      'SECRET_BLIND_REASON_E2E',
      'SECRET_BLIND_ACTIVITY_E2E',
      JSON.stringify({ diagnosticMessage: 'SECRET_BLIND_DIAG_E2E', preview: 'SECRET_BLIND_PREVIEW_E2E' }),
      '2026-12-26T02:00:30.000Z',
      '2026-12-26T02:00:30.000Z',
      '2026-12-26T02:00:30.000Z',
    );
  } finally {
    db.close();
  }

  const env = createReactDomTestEnv(1240);
  const stopCalls: Array<Record<string, unknown>> = [];

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'light', containerDimensions: { width: 1240 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        const listed = store.listBoard({ limit: 20, conversationId: convId });
        return {
          structuredContent: {
            ok: true,
            data: { ...listed, conversationId: convId, hasConversationContext: true },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (typeof args['caseId'] === 'string') {
          const detail = store.queryBoardCaseDetail(args['caseId']);
          return { structuredContent: { ok: true, data: detail } };
        }
        if (typeof args['runId'] === 'string') {
          const detail = store.queryBoardRunDetail(args['runId']);
          return { structuredContent: { ok: true, data: detail } };
        }
      }
      if (name === 'overseer_stop') {
        stopCalls.push(args);
        return { structuredContent: { ok: true, data: { stopped: true } } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector(`[data-case-group="${blockedStarted.caseId}"]`)) &&
        Boolean(env.root.querySelector(`[data-case-group="${quietCaseId}"]`)),
      '等待真实 Store 投影渲染全部 Case Group',
    );

    // 1. 4 档排序：异常/盲审 fault (rank 0) -> 在途 running (rank 1) -> 静默 converged (rank 2，即使时间戳最新)
    const activeLane = env.root.querySelector('[data-lane="active"]')!;
    const renderedGroupIds = activeLane
      .querySelectorAll('[data-case-group]')
      .map((el) => el.getAttribute('data-case-group'));
    assert.deepEqual(
      renderedGroupIds,
      [blindCaseId, blockedStarted.caseId, activeCaseId, quietCaseId],
      '同泳道必须按 4 档排序：需处置 fault -> 在途 running -> 静默 waiting/converged',
    );

    // 2. 零活跃 waiting Case（blocked & quiet converged）均隐藏列表与详情红停按钮
    const blockedGroup = env.root.querySelector(`[data-case-group="${blockedStarted.caseId}"]`)!;
    assert.equal(blockedGroup.querySelector('button[data-action="stop-case"]'), null);
    const quietGroup = env.root.querySelector(`[data-case-group="${quietCaseId}"]`)!;
    assert.equal(quietGroup.querySelector('button[data-action="stop-case"]'), null);

    // 异常 Case 列表卡展示中文主因 · 同态子因、阻断于时刻前缀、静态芯片（ov-suggested-chip）
    const blockedHeadText = blockedGroup.querySelector('.ov-case-group-head')!.collectText();
    assert.ok(
      blockedHeadText.includes('子运行被阻断 · 需人工交互或权限未放行'),
      `异常 Case 卡应展示中文主因与同态子因，实得：${blockedHeadText}`,
    );
    assert.ok(blockedHeadText.includes('阻断于 '), '时刻前缀必须带「于」字消歧');
    const listSuggestedChip = blockedGroup.querySelector('[data-suggested-action="resume"]')!;
    assert.ok(listSuggestedChip.getAttribute('class')?.includes('ov-suggested-chip'));

    // 点开异常 Case 详情：零红停按钮、等待面板展示中文主因·子因与可点 .ov-suggested-btn
    blockedGroup.querySelector('.ov-case-group-head')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`[data-detail-case-id="${blockedStarted.caseId}"]`)),
      '切换至异常 Case 详情',
    );
    const blockedDetail = env.root.querySelector(`[data-detail-case-id="${blockedStarted.caseId}"]`)!;
    assert.equal(blockedDetail.querySelector('button[data-action="detail-stop-case"]'), null);
    assert.ok(blockedDetail.collectText().includes('子运行被阻断 · 需人工交互或权限未放行'));
    const detailSuggestedBtn = blockedDetail.querySelector('button[data-suggested-action="resume"]')!;
    assert.ok(detailSuggestedBtn.getAttribute('class')?.includes('ov-suggested-btn'));
    assert.equal(stopCalls.length, 0);

    // 3. 展开在途 Case 的已结束运行，验证已完成 Run 展示具体 preview 而非 Store 泛化「执行完成」
    const activeGroup = env.root.querySelector(`[data-case-group="${activeCaseId}"]`)!;
    assert.ok(activeGroup.querySelector('button[data-action="stop-case"]'), '在途 running Case 必须保留停止按钮');
    activeGroup.querySelector('button[data-action="toggle-case-runs"]')!.click();
    await waitForDomCondition(
      () => Boolean(activeGroup.querySelector(`article[data-run-id="${doneRunId}"]`)),
      '展开在途 Case 已结束 Run',
    );
    const doneRowText = activeGroup.querySelector(`article[data-run-id="${doneRunId}"]`)!.collectText();
    assert.ok(
      doneRowText.includes('已完成停控谓词与中文原因改造，单测全绿'),
      `已完成 Run 必须优先展示 preview，实得：${doneRowText}`,
    );

    // 点击在途 Case 的停止按钮正常发起 overseer_stop
    activeGroup.querySelector('button[data-action="stop-case"]')!.click();
    await waitForDomCondition(() => stopCalls.length === 1, '在途 running Case 停止按钮触发 overseer_stop');
    assert.equal(stopCalls[0]!['caseId'], activeCaseId);

    // 4. 盲审 Run 去遮罩直出：展开盲审案已结束运行并点开 Run 详情，直接可见真实原因/活动/诊断与预览（无盲审遮罩墙）
    const blindGroup = env.root.querySelector(`[data-case-group="${blindCaseId}"]`)!;
    blindGroup.querySelector('button[data-action="toggle-case-runs"]')!.click();
    await waitForDomCondition(
      () => Boolean(blindGroup.querySelector(`article[data-run-id="${blindRunId}"]`)),
      '展开盲审案已结束 Run',
    );
    blindGroup.querySelector(`article[data-run-id="${blindRunId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`[data-detail-run-id="${blindRunId}"]`)),
      '打开盲审 Run 详情',
    );
    const blindDetailEl = env.root.querySelector(`[data-detail-run-id="${blindRunId}"]`)!;
    assert.equal(blindDetailEl.getAttribute('data-blind-hidden'), null);
    assert.equal(blindDetailEl.querySelector('[data-blind-masked="true"]'), null);
    const blindDetailText = blindDetailEl.collectText();
    assert.ok(
      blindDetailText.includes('SECRET_BLIND_REASON_E2E') ||
        blindDetailText.includes('SECRET_BLIND_DIAG_E2E') ||
        blindDetailText.includes('SECRET_BLIND_PREVIEW_E2E'),
      `去遮罩后盲审 Run 详情应直接可见诊断与预览，实得：${blindDetailText}`,
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
