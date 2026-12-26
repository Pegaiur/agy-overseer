// tests/integration/gate5-board-ui-and-projection.test.ts — Gate 5 端到端闭环：真实 Sidecar -> MCP 10 工具 -> React 19 BoardApp + controller/lifecycle、4 类出点、盲审/临时遮罩、wait superseded 与 14 字段错误透传

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { ERROR_CODES, SUGGESTED_ACTION_LABELS } from '@ovsr/protocol';
import { createRuntimeLayout, realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { startSidecar, type OpenTargetRequest } from '@ovsr/sidecar';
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
  assert.ok(compiledJs.length > 0, 'esbuild 应输出 Gate 5 mountReactBoard 模块');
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

test('Gate 5 端到端闭环：真实 Sidecar -> MCP -> React 19 mountReactBoard 真实挂载与交互点击（盲审屏蔽、临时线程遮罩、4 类 data-exit-class、unresolvedRunIds 与 open_scene/stop）', async () => {
  const domEnv = createReactDomTestEnv(1200);
  const mountReactBoard = await loadMountReactBoard();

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
  const fakeScript = {
    autoSettle: false,
    onStop: (_cause: string, ctrl: { settle(o: { status: 'cancelled'; reason: string }): void }) => {
      ctrl.settle({ status: 'cancelled', reason: 'user_stop' });
      return {
        protocolStop: true,
        forced: false,
        killExit: null,
        exitSeen: true,
        closeSeen: true,
        residualRisk: null,
      };
    },
  };
  const registry = new DriverRegistry()
    .registerAdapter(createFakeDriver({ id: 'fake', defaultScript: fakeScript }))
    .registerAdapter(createFakeDriver({ id: 'agy-acp', defaultScript: fakeScript }));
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
  const calledToolInvocations: Array<{ name: string; args: Record<string, unknown> }> = [];
  const calledTools: string[] = [];
  const bridgeApp: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark' };
    },
    async callServerTool({ name, arguments: args }) {
      const normalizedArgs = (args ?? {}) as Record<string, unknown>;
      calledTools.push(name);
      calledToolInvocations.push({ name, args: normalizedArgs });
      return await callMcpTool(mcp, ++rpcId, name, normalizedArgs);
    },
  };

  let cleanup: (() => void) | undefined;

  try {
    // 0. 启动一个真实在途活跃 Case（用于验证 UI -> MCP overseer_stop -> Sidecar 完整停止闭环）
    const activeStartedRes = await callMcpTool(mcp, 0, 'overseer_case', {
      requestId: 'req-g5-active-stop',
      action: 'start',
      template: 'consult',
      projectPath: repoDir,
      title: '运行中可停协作',
      brief: '验证真实在途 Case 停止闭环',
      members: [{ id: 'm1', profile: 'worker', role: 'advisor', access: 'read' }],
    });
    const activeCaseId = String(
      (activeStartedRes.structuredContent?.['data'] as { caseId?: string } | undefined)?.caseId ?? '',
    );
    assert.ok(activeCaseId.length > 0, `必须成功启动在途可停 Case：${JSON.stringify(activeStartedRes)}`);

    // 1. 经真实 MCP open_board 获取 bootstrap 并调用真实 mountReactBoard 挂载 React 19 <BoardApp />
    const bootRes = await callMcpTool(mcp, 1, 'overseer_open_board', {});
    cleanup = await mountReactBoard({
      app: bridgeApp,
      doc: domEnv.doc,
      win: domEnv.win,
      root: domEnv.root,
    });
    bridgeApp.ontoolresult?.(bootRes);
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('article[data-case-id="case-interrupted"]')),
      '初始渲染 4 类 Case 卡片',
    );

    // 验证 UI 仅调用合法看板工具
    assert.equal(calledTools.includes('overseer_board_list'), true);

    const boardEl = domEnv.root.querySelector('[data-renderer="react19"]');
    assert.ok(boardEl, '必须通过 mountReactBoard 真实渲染 data-renderer="react19"');
    assert.equal(boardEl.getAttribute('data-layout'), 'wide');

    // 验证 4 类 data-exit-class 卡片全部正确渲染
    for (const [cid, expectedClass] of [
      ['case-conv', 'converged'],
      ['case-ruling', 'needs_ruling'],
      ['case-fault', 'fault'],
      ['case-interrupted', 'interrupted'],
    ] as const) {
      const card = domEnv.root.querySelector(`article[data-case-id="${cid}"]`);
      assert.ok(card, `应渲染 Case 卡片 ${cid}`);
      assert.equal(card.getAttribute('data-exit-class'), expectedClass);
    }

    // 验证全屏文本绝不泄露盲审正文或临时线程 ID
    const initialText = domEnv.root.collectText();
    assert.equal(initialText.includes('SECRET_BLIND_PREVIEW'), false);
    assert.equal(initialText.includes('SECRET_ACTIVITY_TEXT'), false);
    assert.equal(initialText.includes('thr_ephem_hidden_9999'), false);

    // 验证真实展开母协作已结束运行折叠条后，点击嵌套临时线程 Run 详情切换到 run-ephem-g5、渲染「临时轮」徽章且绝不亮「打开现场」按钮、绝不暴露 threadId
    const toggleConvRunsBtn = domEnv.root.querySelector('button[data-action="toggle-case-runs"][data-case-id="case-conv"]');
    assert.ok(toggleConvRunsBtn, 'case-conv 必须渲染下属已结束运行折叠条');
    toggleConvRunsBtn.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('article[data-run-id="run-ephem-g5"]')),
      '展开 case-conv 折叠条渲染临时线程 Run 行',
    );
    const ephemCard = domEnv.root.querySelector('article[data-run-id="run-ephem-g5"]');
    assert.ok(ephemCard, '列表必须渲染临时线程 Run 卡片');
    assert.equal(ephemCard.getAttribute('data-nested-run'), 'true');
    ephemCard.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('[data-detail-run-id="run-ephem-g5"]')),
      '点击选中 run-ephem-g5 详情',
    );
    const ephemDetail = domEnv.root.querySelector('[data-detail-run-id="run-ephem-g5"]')!;
    const ephemDetailText = ephemDetail.collectText();
    assert.ok(ephemDetailText.includes('临时轮'));
    assert.equal(
      ephemDetail.querySelector('[data-action="detail-open-scene"]'),
      null,
      '临时线程 Run 绝不得亮打开现场按钮',
    );
    assert.equal(ephemDetailText.includes('thr_ephem_hidden_9999'), false);

    // 2. 真实点击 case-ruling（盲审）验证概览、时间线与运行 Tab 真实切换、内容节点就绪且绝不泄露答卷正文
    const rulingCard = domEnv.root.querySelector('article[data-case-id="case-ruling"]');
    assert.ok(rulingCard);
    rulingCard.click();
    await waitForDomCondition(
      () =>
        Boolean(domEnv.root.querySelector('[data-detail-case-id="case-ruling"]')) &&
        calledTools.includes('overseer_board_detail'),
      '点击选中 case-ruling 详情',
    );
    const tabExpectations: ReadonlyArray<{
      readonly tab: 'overview' | 'timeline' | 'runs';
      readonly ready: () => boolean;
    }> = [
      {
        tab: 'overview',
        ready: () =>
          (domEnv.root.querySelector('[data-detail-case-id="case-ruling"]')?.collectText() ?? '').includes('协作概要'),
      },
      {
        tab: 'timeline',
        ready: () =>
          Boolean(domEnv.root.querySelector('[data-detail-case-id="case-ruling"] .ov-case-post-list')) &&
          (domEnv.root.querySelector('[data-detail-case-id="case-ruling"]')?.collectText() ?? '').includes('请盲审'),
      },
      {
        tab: 'runs',
        ready: () =>
          domEnv.root
            .querySelector('[data-detail-case-id="case-ruling"] [data-embedded-run-id="run-blind-g5"]')
            ?.getAttribute('data-blind-hidden') === 'true',
      },
    ];
    for (const { tab, ready } of tabExpectations) {
      const tabBtn = domEnv.root.querySelector(`button[data-case-tab="${tab}"]`);
      assert.ok(tabBtn, `盲审 Case 详情应存在 ${tab} Tab`);
      tabBtn.click();
      await waitForDomCondition(
        () => tabBtn.getAttribute('aria-selected') === 'true' && ready(),
        `切换 case-ruling ${tab} Tab 并渲染对应内容`,
      );
      const detailText = domEnv.root.querySelector('[data-detail-case-id="case-ruling"]')!.collectText();
      assert.equal(detailText.includes('SECRET_BLIND_POST_BODY'), false, `盲审 Case(${tab}) 绝不得泄露答卷正文`);
      assert.equal(detailText.includes('SECRET_BLIND_PREVIEW'), false);
    }
    const rulingDetailResp = await callMcpTool(mcp, 48, 'overseer_board_detail', { caseId: 'case-ruling' });
    const rulingEmbeddedRuns = (
      rulingDetailResp.structuredContent?.['data'] as { runs: Array<Record<string, unknown>> }
    ).runs;
    assert.equal(
      typeof rulingEmbeddedRuns[0]?.['triggerPostId'],
      'number',
      'board_detail({caseId}).runs[] 必须携带 triggerPostId',
    );

    // 3. 真实点击 case-fault 验证 unresolvedRunIds、建议动作中文徽章与 .ov-case-occupancy 独立占位区（无自动清除按钮）
    const faultCard = domEnv.root.querySelector('article[data-case-id="case-fault"]');
    assert.ok(faultCard);
    faultCard.click();
    await waitForDomCondition(
      () =>
        Boolean(domEnv.root.querySelector('[data-detail-case-id="case-fault"]')) &&
        Boolean(domEnv.root.querySelector('section[data-occupancy-section="true"]')),
      '点击选中 case-fault 详情与占位区',
    );
    const faultDetail = domEnv.root.querySelector('[data-detail-case-id="case-fault"]')!;
    const faultText = faultDetail.collectText();
    assert.ok(faultText.includes('run-unk-1'));
    assert.ok(faultText.includes(SUGGESTED_ACTION_LABELS.release));
    assert.ok(domEnv.root.collectText().includes('未停稳占位 1'));
    const occSection = faultDetail.querySelector('section[data-occupancy-section="true"]');
    assert.ok(occSection, '必须渲染独立占位区 .ov-case-occupancy');
    assert.equal(occSection.querySelectorAll('button').length, 0, '占位区严禁自动清除按钮');

    // 4. 真实点击 case-conv 卡片与详情「打开现场」按钮，验证 UI -> MCP overseer_open_scene(case-conv) -> Sidecar openTarget
    const convCard = domEnv.root.querySelector('article[data-case-id="case-conv"]');
    assert.ok(convCard);
    convCard.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('[data-detail-case-id="case-conv"]')),
      '点击选中 case-conv 详情',
    );
    const openSceneBtn = domEnv.root.querySelector(
      '[data-detail-case-id="case-conv"] button[data-action="detail-open-scene-case"]',
    );
    assert.ok(openSceneBtn, 'case-conv 详情必须渲染可点击的「打开现场」按钮');
    assert.equal(openSceneBtn.getAttribute('data-case-id'), 'case-conv');
    openSceneBtn.click();
    await waitForDomCondition(() => opened.length === 1, '等待 overseer_open_scene 到达 openTarget');
    assert.equal(opened[0]!.kind, 'workspace');
    assert.ok(
      calledToolInvocations.some((c) => c.name === 'overseer_open_scene' && c.args['caseId'] === 'case-conv'),
      '点击打开现场必须精确向 MCP 传入目标 caseId=case-conv',
    );

    // 4b. 零活跃 waiting（case-interrupted）禁停反例 + 真实活跃 Case（case-active-stop）保留 UI -> MCP overseer_stop -> Sidecar 完整停止闭环
    const interruptedCard = domEnv.root.querySelector('article[data-case-id="case-interrupted"]');
    assert.ok(interruptedCard);
    assert.equal(
      interruptedCard.querySelector('button[data-action="stop-case"]'),
      null,
      '零活跃 waiting Case（case-interrupted）列表卡严禁渲染停止按钮',
    );
    interruptedCard.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector('[data-detail-case-id="case-interrupted"]')),
      '点击选中 case-interrupted 详情',
    );
    assert.equal(
      domEnv.root.querySelector('[data-detail-case-id="case-interrupted"] button[data-action="detail-stop-case"]'),
      null,
      '零活跃 waiting Case（case-interrupted）详情顶栏严禁渲染停止按钮',
    );

    const activeStopCard = domEnv.root.querySelector(`article[data-case-id="${activeCaseId}"]`);
    assert.ok(activeStopCard, '应渲染活跃运行中的在途可停 Case 卡片');
    activeStopCard.click();
    await waitForDomCondition(
      () => Boolean(domEnv.root.querySelector(`[data-detail-case-id="${activeCaseId}"]`)),
      '点击选中在途可停 Case 详情',
    );
    const stopCaseBtn = domEnv.root.querySelector(
      `[data-detail-case-id="${activeCaseId}"] button[data-action="detail-stop-case"]`,
    );
    assert.ok(stopCaseBtn, '活跃 running Case 详情必须渲染可点击的「停止协作」按钮');
    assert.equal(stopCaseBtn.getAttribute('data-case-id'), activeCaseId);
    stopCaseBtn.click();
    await waitForDomCondition(
      () => domEnv.root.collectText().includes(`已提交停止协作：${activeCaseId}`),
      '等待 overseer_stop 反馈横幅',
    );
    assert.ok(
      calledToolInvocations.some((c) => c.name === 'overseer_stop' && c.args['caseId'] === activeCaseId),
      '点击 UI 停止按钮必须真实向 MCP overseer_stop 传入活跃 caseId',
    );

    // 5. 验证 overseer_wait 旧段 superseded 不串入新段 exit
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

    // 6. 验证封闭 14 字段错误透传契约
    const allowed14ErrorKeys = new Set([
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
      'conflictingCaseIds',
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
      Object.keys(errObj).filter((k) => !allowed14ErrorKeys.has(k)),
      [],
      '错误对象严禁出现 14 封闭字段外的越界键',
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
      Object.keys(unresolvedErr).filter((k) => !allowed14ErrorKeys.has(k)),
      [],
      'STALE_CONTROL 错误对象严禁出现 14 封闭字段外的越界键',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    domEnv.restoreGlobals();
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
