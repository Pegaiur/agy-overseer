// tests/integration/ui-react-wave3.test.ts — Wave 3 端到端集成测试：时间线分组/控制帖折叠/结构化动作/席位卡、aux_pane 预览弹窗挂载与清除、global 降级复制、零 sendMessage 与红框零按钮

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  BoardCaseDetailProjection,
  BoardRunDetailProjection,
} from '@ovsr/protocol/ui';
import type {
  HostUpdateModelContextParams,
  McpAppLike,
  McpToolResultLike,
} from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makePost,
  makeRun,
  makeWs,
} from '../support/ui-react-test-helpers.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = path.resolve(__dirname, '..', '..', 'packages', 'ui', 'src');

function collectUiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectUiFiles(full));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full);
    }
  }
  return out;
}

test('Wave 3 静态红线：packages/ui/src 全量源码严禁出现任何 sendMessage 引用或声明', () => {
  const uiFiles = collectUiFiles(UI_SRC_DIR);
  assert.ok(uiFiles.length >= 10);
  for (const filePath of uiFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      content.includes('sendMessage'),
      false,
      `packages/ui/src 严禁包含 sendMessage：${path.relative(UI_SRC_DIR, filePath)}`,
    );
  }
});

test('Wave 3 端到端交互：时间线分组与 control 折叠展开、parsedAction/actionError/options、席位卡、aux_pane 预览挂载与清除、global 隐藏挂载按钮及红框零按钮', async () => {
  const env = createReactDomTestEnv(1200);
  const contextCalls: HostUpdateModelContextParams[] = [];
  let canUpdateCtx = true;

  const caseObj = makeCase({
    caseId: 'case-w3-e2e',
    title: 'Wave 3 协作时间线与上下文联动',
    state: 'waiting',
    reason: 'ask_human',
    revision: 5,
    segment: 2,
    unresolvedRunIds: ['run-w3-unk'],
    exit: {
      class: 'needs_ruling',
      reason: 'ask_human',
      suggestedActions: ['resume:rework', 'release', 'close'],
    },
  });

  const runAuthor = makeRun({
    runId: 'run-w3-author',
    caseId: caseObj.caseId,
    segment: 2,
    memberId: 'author',
    adapter: 'agy-acp',
    status: 'completed',
    preview: '已完成核心改动并准备评审',
  });
  const runUnk = makeRun({
    runId: 'run-w3-unk',
    caseId: caseObj.caseId,
    segment: 2,
    memberId: 'reviewer',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    status: 'unknown',
    releasedAt: null,
  });

  const caseDetail: BoardCaseDetailProjection = makeCaseDetail(caseObj, {
    brief: '验证时间线分组、控制帖折叠、席位角色卡与显式预览弹窗。',
    members: [
      {
        id: 'author',
        alias: '主写作者',
        role: 'author',
        workerId: 'heavy-worker',
        adapter: 'agy-acp',
        model: 'gemini-neon',
        thoughtLevel: 'high',
        access: 'write',
        inlinePeer: true,
      },
      {
        id: 'reviewer',
        alias: '复核席',
        role: 'reviewer',
        profile: 'gpt-expert',
        adapter: 'codex-gpt',
        model: 'gpt-5-codex',
        access: 'read',
        inlinePeer: false,
      },
    ],
    posts: [
      makePost(10, caseObj.caseId, 'brief', { text: 'Segment 1 启动简报' }, { segment: 1 }),
      makePost(
        11,
        caseObj.caseId,
        'control',
        { action: 'pause', source: 'settlement', reason: 'CONTROL_AUDIT_POST_11' },
        { segment: 1, fromMember: null },
      ),
      makePost(
        12,
        caseObj.caseId,
        'reply',
        {
          text: '评审提出修改意见',
          parsedAction: { ok: true, implicit: false, action: { action: 'review', outcome: 'changes_requested' } },
          actionError: { code: 'CHECK_WARN', message: '示例动作错误提示' },
        },
        { segment: 1, fromMember: 'reviewer' },
      ),
      makePost(
        13,
        caseObj.caseId,
        'reply',
        {
          text: 'reply 重复动作围栏',
          actionError: 'duplicate_action',
          parsedAction: {
            ok: false,
            implicit: false,
            errorCode: 'duplicate_action',
            errorReason: 'invalid_action',
            errorMessage: '检测到 2 个 ovsr-action 围栏块，仅允许末尾唯一 1 个。',
          },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        14,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 缺少 outcome',
          parsedAction: {
            ok: false,
            implicit: false,
            errorCode: 'missing_outcome',
            errorReason: 'invalid_action',
            errorMessage: 'rework 阶段 complete 动作缺少必填 outcome 字段。',
          },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        15,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 仅有 errorReason',
          parsedAction: { ok: false, implicit: false, errorReason: 'action_parse_incomplete' },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        16,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 旧对象 error 兼容',
          parsedAction: { ok: false, error: { code: 'STOP_WINDOW_EXPIRED', message: '停稳窗口超时' } },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        17,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 旧字符串 error 兼容',
          parsedAction: { ok: false, error: '旧格式错误文本' },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        18,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 纯 ok:false 兜底',
          parsedAction: { ok: false },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        19,
        caseObj.caseId,
        'reply',
        {
          text: 'reply 无真实错误字段退回字符串 actionError',
          actionError: 'legacy_bare_code',
          parsedAction: { ok: false },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        21,
        caseObj.caseId,
        'delivery',
        {
          text: 'delivery 仅有 errorMessage',
          parsedAction: { ok: false, implicit: false, errorMessage: '仅说明文案无码位' },
        },
        { segment: 1, fromMember: 'author' },
      ),
      makePost(
        20,
        caseObj.caseId,
        'question',
        {
          kind: 'ask_human',
          question: '请选择下一步推进方案？',
          options: [
            { label: '方案 A：原树返工', description: '继续在当前工作树修复' },
            '方案 B：直接结案',
          ],
          parsedAction: { ok: true, implicit: true, action: { action: 'ask_human', outcome: 'approve' } },
        },
        { segment: 2, fromMember: 'author', sourceRunId: runAuthor.runId },
      ),
    ],
    runs: [runAuthor, runUnk],
    workspaces: [makeWs('ws-w3', caseObj.caseId, 'run-w3-unk', '/demo/w3')],
  });

  const runAuthorDetail: BoardRunDetailProjection = {
    ...runAuthor,
    projectRoot: '/demo/w3',
    caseState: 'waiting',
    workspace: null,
  };

  let failCaseDetail = false;
  let currentCaseRev = caseObj.revision;
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return canUpdateCtx ? { serverTools: {}, updateModelContext: {} } : { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async updateModelContext(params) {
      contextCalls.push(params);
      return { ok: true };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-w3',
              conversationId: 'conv-w3',
              runs: [runAuthor, runUnk],
              cases: [{ ...caseObj, revision: currentCaseRev }],
              nextCursor: null,
              casesNextCursor: null,
              hasConversationContext: true,
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && args['caseId'] === caseObj.caseId) {
        if (failCaseDetail) {
          return {
            isError: true,
            structuredContent: { ok: false, error: { code: 'TRANSIENT', message: 'detail refresh failed' } },
          };
        }
        return { structuredContent: { ok: true, data: { ...caseDetail, revision: currentCaseRev } } };
      }
      if (name === 'overseer_board_detail' && args['runId'] === runAuthor.runId) {
        return { structuredContent: { ok: true, data: runAuthorDetail } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await flushReactDom();

    // 1. 选中 Case，验证席位角色卡、等待面板可见 ask_human.options 与 .ov-case-occupancy 零 <button>
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-case-id="${caseObj.caseId}"]`)),
      '渲染 Case 卡片',
    );
    env.root.querySelector(`article[data-case-id="${caseObj.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-section="seat-cards"]')),
      '加载 Case 详情与席位卡',
    );

    const seatsText = env.root.querySelector('[data-section="seat-cards"]')!.collectText();
    assert.ok(seatsText.includes('主写作者') && seatsText.includes('heavy-worker'));
    assert.ok(seatsText.includes('gemini-neon (high)') && seatsText.includes('inlinePeer'));
    assert.ok(seatsText.includes('已完成') && seatsText.includes('未停稳'));

    // 红框严禁包含任何 <button>
    const occSection = env.root.querySelector('[data-occupancy-section="true"]');
    assert.ok(occSection, '应渲染独立占位红框 .ov-case-occupancy');
    assert.equal(occSection.querySelectorAll('button').length, 0, '.ov-case-occupancy 内部必须保持零 <button>');

    // 等待面板展示可见 ask_human.options
    const waitingOpts = env.root.querySelectorAll('button[data-waiting-ask-option]');
    assert.ok(waitingOpts.some((b) => b.getAttribute('data-waiting-ask-option') === '方案 A：原树返工'));
    assert.ok(waitingOpts.some((b) => b.getAttribute('data-waiting-ask-option') === '方案 B：直接结案'));

    // 2. 切换时间线 Tab：验证按 segment 分组、control 帖默认折叠、点击展开与结构化徽章/告警/options 渲染
    env.root.querySelector('button[data-case-tab="timeline"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-timeline-segment="1"]')),
      '渲染 Segment #1 分组',
    );
    assert.ok(env.root.querySelector('[data-timeline-segment="2"]'));
    assert.equal(env.root.collectText().includes('CONTROL_AUDIT_POST_11'), false, 'control 帖默认必须折叠');
    assert.ok(env.root.querySelector('[data-post-outcome="changes_requested"]'));
    const approveBadge = env.root.querySelector('[data-post-outcome="approve"]');
    assert.ok(approveBadge && approveBadge.className.includes('ov-tone-green'), '真实协议 approve 必须渲染绿色正色调');
    assert.ok(env.root.querySelector('[data-post-id="12"] [data-post-action-error="true"]')?.collectText().includes('[CHECK_WARN] 示例动作错误提示'));
    assert.ok(
      env.root
        .querySelector('[data-post-id="13"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('[duplicate_action] 检测到 2 个 ovsr-action 围栏块，仅允许末尾唯一 1 个。'),
      'reply 字符串 actionError 不得吞掉 parsedAction.errorMessage',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="14"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('[missing_outcome] rework 阶段 complete 动作缺少必填 outcome 字段。'),
      'delivery 无 actionError 必须读取 parsedAction.errorCode 与 errorMessage',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="15"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('[action_parse_incomplete]'),
      '仅有 errorReason 时应展示 [errorReason]',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="16"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('[STOP_WINDOW_EXPIRED] 停稳窗口超时'),
      '旧对象 parsedAction.error 兼容格式须保持',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="17"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('旧格式错误文本'),
      '旧字符串 parsedAction.error 兼容格式须保持',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="18"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('协作动作解析失败'),
      '纯 parsedAction.ok === false 无错误字段须回退默认文案',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="19"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('legacy_bare_code'),
      '无真实错误字段与旧 error 时应退回字符串 actionError',
    );
    assert.ok(
      env.root
        .querySelector('[data-post-id="21"] [data-post-action-error="true"]')
        ?.collectText()
        .includes('仅说明文案无码位'),
      '仅有 errorMessage 时应直接展示文案',
    );
    assert.ok(env.root.querySelector('[data-post-implicit="true"]'));
    const timelineOptBtn = env.root
      .querySelectorAll('button[data-ask-option-label]')
      .find((b) => b.getAttribute('data-ask-option-label') === '方案 A：原树返工');
    assert.ok(timelineOptBtn);

    // 点击展开 control 系统控制帖：验证 string payload.action 清晰呈现
    const toggleControlBtn = env.root.querySelector('button[data-action="toggle-control-posts"]');
    assert.ok(toggleControlBtn);
    toggleControlBtn.click();
    await waitForDomCondition(
      () => env.root.collectText().includes('CONTROL_AUDIT_POST_11'),
      '展开系统控制帖',
    );
    const controlPostEl = env.root.querySelector('[data-post-id="11"]');
    assert.ok(controlPostEl && controlPostEl.collectText().includes('控制动作：pause'), '展开控制帖必须显示具体控制动作');

    // 3. aux_pane 显式预览弹窗 -> 确认挂载 updateModelContext -> 切至 global 再切回 aux_pane 仍保留胶囊并可显式清除
    timelineOptBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')),
      '打开显式上下文预览弹窗',
    );
    assert.equal(contextCalls.length, 0, '未点击确认前严禁调用 updateModelContext');
    const previewText = env.root.querySelector('[data-preview-text="true"]')!.collectText();
    assert.ok(previewText.includes('方案 A：原树返工') && previewText.includes(caseObj.caseId));

    // 点击确认挂载
    env.root.querySelector('button[data-action="confirm-attach-context"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-attached-context="true"]')),
      '挂载成功并显示顶部胶囊条',
    );
    assert.equal(contextCalls.length, 1);
    assert.equal(
      contextCalls[0]!.content[0]!._meta?.['com.google.antigravity/ui']?.label,
      `回复选项「方案 A：原树返工」 · ${caseObj.caseId}`,
    );

    // 3b. 列表推进 revision 且详情刷新失败 -> 已打开的过期预览被关闭，且过期提问/选项不可点击生成新 rev 草稿
    timelineOptBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')),
      '重新打开人工回复预览弹窗',
    );
    currentCaseRev = caseObj.revision + 1;
    failCaseDetail = true;
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-context-preview-modal="true"]') === null &&
        Boolean(env.root.querySelector('[data-detail-stale="true"]')),
      '版本推进且详情拉取失败时关闭过期预览并阻断过期提问',
    );
    assert.equal(
      env.root.querySelectorAll('button[data-waiting-ask-option]').length,
      0,
      '详情过期期间严禁继续渲染可点击的历史提问选项',
    );
    assert.equal(
      env.root.querySelectorAll('button[data-ask-option-label]').length,
      0,
      '详情过期期间时间线严禁继续渲染可点击的历史提问选项',
    );

    // 4. 选中非盲审 Run 验证 aux_pane 显示挂载按钮；切至 global 后隐藏挂载按钮并实际点击复制校验剪贴板；切回 aux_pane 后胶囊恢复且可显式清除
    const copiedTexts: string[] = [];
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        userAgent: 'NodeMiniDom/1.0',
        clipboard: {
          async writeText(t: string) {
            copiedTexts.push(t);
          },
        },
      },
    });
    try {
      const toggleCaseRunsBtn = env.root.querySelector(
        `button[data-action="toggle-case-runs"][data-case-id="${caseObj.caseId}"]`,
      );
      toggleCaseRunsBtn?.click();
      await waitForDomCondition(
        () => Boolean(env.root.querySelector(`article[data-run-id="${runAuthor.runId}"]`)),
        '展开母 Case 已结束运行并渲染 author Run 行',
      );
      env.root.querySelector(`article[data-run-id="${runAuthor.runId}"]`)!.click();
      await waitForDomCondition(
        () => Boolean(env.root.querySelector('button[data-action="attach-run-context"]')),
        'aux_pane 渲染 Run 挂载按钮',
      );

      canUpdateCtx = false;
      app.onhostcontextchanged?.({ theme: 'dark', containerDimensions: { width: 1200 } });
      await waitForDomCondition(
        () =>
          env.root.querySelector('button[data-action="attach-run-context"]') === null &&
          env.root.querySelector('[data-attached-context="true"]') === null &&
          Boolean(env.root.querySelector('button[data-action="copy-run-context"]')),
        'global 视图隐藏挂载与胶囊按钮并降级纯文本复制',
      );
      assert.equal(env.root.querySelector('[data-renderer="react19"]')?.getAttribute('data-context-capable'), 'false');

      env.root.querySelector('button[data-action="copy-run-context"]')!.click();
      await waitForDomCondition(() => copiedTexts.length === 1, 'global 视图点击复制真实写入剪贴板');
      assert.ok(copiedTexts[0]!.includes(runAuthor.runId) && copiedTexts[0]!.includes(caseObj.caseId));
      assert.equal(/(?:[a-z0-9_.:/-]*__)?overseer_[a-z0-9_]+/i.test(copiedTexts[0]!), false);

      // 切回 aux_pane：之前已挂载胶囊未在宿主清除，必须恢复显示并支持显式清除
      canUpdateCtx = true;
      app.onhostcontextchanged?.({ theme: 'dark', containerDimensions: { width: 1200 } });
      await waitForDomCondition(
        () => Boolean(env.root.querySelector('[data-attached-context="true"]')),
        '切回 aux_pane 恢复已挂载胶囊条',
      );
      env.root.querySelector('button[data-action="clear-model-context"]')!.click();
      await waitForDomCondition(
        () => env.root.querySelector('[data-attached-context="true"]') === null,
        '显式清除已挂载上下文胶囊条',
      );
      assert.equal(contextCalls.length, 2);
      assert.deepEqual(contextCalls[1], { content: [] });
    } finally {
      if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
      else delete (globalThis as Record<string, unknown>)['navigator'];
    }
  } finally {
    cleanup?.();
    env.restoreGlobals();
  }
});

test('Wave 3 回归：详情独立刷新推进版本或标记不完整时关闭已打开预览（禁挂载/禁复制），尾页 more_cases 推进版本同步标脏阻断旧选项', async () => {
  const env = createReactDomTestEnv(1200);
  const contextCalls: HostUpdateModelContextParams[] = [];
  const copiedTexts: string[] = [];
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      userAgent: 'NodeMiniDom/1.0',
      clipboard: {
        async writeText(t: string) {
          copiedTexts.push(t);
        },
      },
    },
  });

  const c1 = makeCase({
    caseId: 'case-race-rev',
    state: 'waiting',
    revision: 5,
    segment: 1,
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
  });
  const cTail = makeCase({
    caseId: 'case-tail-stale',
    state: 'waiting',
    revision: 5,
    segment: 1,
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume'] },
  });
  const makeDetailFor = (base: ReturnType<typeof makeCase>, qText: string, optLabel: string): BoardCaseDetailProjection =>
    makeCaseDetail(base, {
      posts: [
        makePost(1, base.caseId, 'question', { kind: 'ask_human', question: qText, options: [optLabel] }, { segment: base.segment }),
      ],
    });

  let detailMode: 'ok_rev5' | 'fail_inc' | 'advance_rev6' = 'ok_rev5';
  let tailDetailFail = false;
  let tailPageRev = 5;
  let tailPageSeg = 1;
  let holdDetailResolve: ((res: McpToolResultLike) => void) | null = null;
  let holdNextDetail = false;
  let canUpdateCtx = true;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return canUpdateCtx ? { serverTools: {}, updateModelContext: {} } : { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async updateModelContext(params) {
      contextCalls.push(params);
      return { ok: true };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        if (args['casesCursor'] === 'cur-tail') {
          return {
            structuredContent: {
              ok: true,
              data: {
                instanceId: 'sc-race',
                runs: [],
                cases: [{ ...cTail, revision: tailPageRev, segment: tailPageSeg }],
                nextCursor: null,
                casesNextCursor: 'cur-tail-2',
              },
            },
          };
        }
        if (args['casesCursor'] === 'cur-tail-2') {
          return {
            structuredContent: {
              ok: true,
              data: {
                instanceId: 'sc-race',
                runs: [],
                cases: [{ ...cTail, revision: tailPageRev, segment: tailPageSeg }],
                nextCursor: null,
                casesNextCursor: null,
              },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-race',
              runs: [],
              cases: [c1],
              nextCursor: null,
              casesNextCursor: 'cur-tail',
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && args['caseId'] === c1.caseId) {
        const buildResp = (): McpToolResultLike => {
          if (detailMode === 'fail_inc') {
            return { isError: true, structuredContent: { ok: false, error: { code: 'ERR', message: 'inc fail' } } };
          }
          if (detailMode === 'advance_rev6') {
            return {
              structuredContent: {
                ok: true,
                data: makeDetailFor({ ...c1, revision: 6 }, '新问题 Q2', '新选项 A2'),
              },
            };
          }
          return {
            structuredContent: {
              ok: true,
              data: makeDetailFor(c1, '旧问题 Q1', '旧选项 A1'),
            },
          };
        };
        if (holdNextDetail) {
          holdNextDetail = false;
          return await new Promise<McpToolResultLike>((resolve) => {
            holdDetailResolve = resolve;
          });
        }
        return buildResp();
      }
      if (name === 'overseer_board_detail' && args['caseId'] === cTail.caseId) {
        if (tailDetailFail) {
          return { isError: true, structuredContent: { ok: false, error: { code: 'ERR', message: 'tail fail' } } };
        }
        return { structuredContent: { ok: true, data: makeDetailFor(cTail, '尾页旧问题', '尾页旧选项') } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector(`article[data-case-id="${c1.caseId}"]`)), '加载 c1');

    // 1. 选中 c1，等待旧选项 A1 出现
    env.root.querySelector(`article[data-case-id="${c1.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')),
      '渲染旧选项 A1',
    );

    // 2. 收起后重开 c1 触发增量请求（先挂起），在返回前打开旧选项 A1 预览弹窗，然后令增量请求失败标记 incomplete -> 弹窗自动关闭且未挂载
    env.root.querySelector('button[data-action="close-detail"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '关闭 Popover');
    holdNextDetail = true;
    detailMode = 'fail_inc';
    env.root.querySelector(`article[data-case-id="${c1.caseId}"]`)!.click();
    await waitForDomCondition(
      () => holdDetailResolve !== null && Boolean(env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')),
      '挂起增量详情请求并显示缓存旧选项',
    );
    env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')), '打开旧选项预览');
    holdDetailResolve!({ isError: true, structuredContent: { ok: false, error: { code: 'ERR', message: 'inc fail' } } });
    holdDetailResolve = null;
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-context-preview-modal="true"]') === null &&
        Boolean(env.root.querySelector('[data-posts-incomplete="true"]')),
      '增量失败标记 incomplete 自动关闭过期预览弹窗',
    );
    assert.equal(contextCalls.length, 0);

    // 3. 恢复 ok_rev5 -> 再次在详情请求返回前打开预览，随后详情独立推进至 rev=6 -> 自动关闭 rev=5 预览，剪贴板零旧选项写入
    env.root.querySelector('button[data-action="close-detail"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '关闭 Popover 以恢复 rev=5');
    detailMode = 'ok_rev5';
    env.root.querySelector(`article[data-case-id="${c1.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')),
      '恢复 rev=5 旧选项 A1',
    );
    env.root.querySelector('button[data-action="close-detail"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '关闭 Popover 以挂起 rev=6');
    holdNextDetail = true;
    env.root.querySelector(`article[data-case-id="${c1.caseId}"]`)!.click();
    await waitForDomCondition(
      () => holdDetailResolve !== null && Boolean(env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')),
      '挂起 rev=6 详情请求',
    );
    env.root.querySelector('button[data-waiting-ask-option="旧选项 A1"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')), '打开 rev=5 预览');
    holdDetailResolve!({
      structuredContent: { ok: true, data: makeDetailFor({ ...c1, revision: 6 }, '新问题 Q2', '新选项 A2') },
    });
    holdDetailResolve = null;
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-context-preview-modal="true"]') === null &&
        Boolean(env.root.querySelector('button[data-waiting-ask-option="新选项 A2"]')),
      '详情独立推进 rev=6 时自动关闭 rev=5 预览并切至新选项 A2',
    );
    assert.equal(copiedTexts.length, 0);

    // 4. 尾页 more_cases 返回 rev=6 / seg=2 推进已缓存 rev=5 / seg=1 详情 -> 必须标脏且在 global 模式下阻断点击复制旧选项
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`article[data-case-id="${cTail.caseId}"]`)), '加载尾页 Case');
    env.root.querySelector(`article[data-case-id="${cTail.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-waiting-ask-option="尾页旧选项"]')),
      '加载尾页旧详情 rev=5',
    );

    // 模拟再次翻尾页收到 rev=6, seg=2 且切至 global 模式、详情加载失败
    tailPageRev = 6;
    tailPageSeg = 2;
    tailDetailFail = true;
    canUpdateCtx = false;
    app.onhostcontextchanged?.({ theme: 'dark', containerDimensions: { width: 1200 } });
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-action="load-more-history"]')),
      '存在下一尾页游标 cur-tail-2',
    );
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('[data-detail-stale="true"]')) &&
        env.root.querySelector('button[data-waiting-ask-option="尾页旧选项"]') === null,
      'more_cases 推进版本至 rev=6/seg=2 后必须同步标脏并隐藏旧选项',
    );
    assert.equal(copiedTexts.length, 0);
  } finally {
    cleanup?.();
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete (globalThis as Record<string, unknown>)['navigator'];
    env.restoreGlobals();
  }
});

test('Wave 3 回归：增量检测到段跳后全量重拉期间及失败后立即标脏关闭旧预览，严禁继续复制或挂载旧草稿', async () => {
  const env = createReactDomTestEnv(1200);
  const contextCalls: HostUpdateModelContextParams[] = [];
  const copiedTexts: string[] = [];
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      userAgent: 'NodeMiniDom/1.0',
      clipboard: {
        async writeText(t: string) {
          copiedTexts.push(t);
        },
      },
    },
  });

  const cSeg = makeCase({
    caseId: 'case-seg-jump-fail',
    state: 'waiting',
    revision: 5,
    segment: 1,
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume'] },
  });
  const detailRev5 = makeCaseDetail(cSeg, {
    posts: [
      makePost(1, cSeg.caseId, 'question', { kind: 'ask_human', question: '旧段提问 Q1', options: ['旧段选项 A1'] }, { segment: 1 }),
    ],
  });
  const detailSeg2 = makeCaseDetail({ ...cSeg, revision: 6, segment: 2 }, {
    posts: [
      makePost(2, cSeg.caseId, 'brief', { text: '新段简报' }, { segment: 2 }),
    ],
  });

  let triggerSegJumpAndFailFull = false;
  let holdFullResolve: ((r: McpToolResultLike) => void) | null = null;
  let fullFetchCount = 0;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {}, updateModelContext: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async updateModelContext(params) {
      contextCalls.push(params);
      return { ok: true };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        const segCaseItem = triggerSegJumpAndFailFull
          ? { ...cSeg, updatedAt: '2026-12-25T10:05:00.000Z' }
          : cSeg;
        return {
          structuredContent: {
            ok: true,
            data: { instanceId: 'sc-seg', runs: [], cases: [segCaseItem], nextCursor: null, casesNextCursor: null },
          },
        };
      }
      if (name === 'overseer_board_detail' && args['caseId'] === cSeg.caseId) {
        if (!triggerSegJumpAndFailFull) {
          return { structuredContent: { ok: true, data: detailRev5 } };
        }
        if (typeof args['afterPostId'] === 'number') {
          // 增量返回 rev=6 / segment=2，触发强制全量重拉
          return { structuredContent: { ok: true, data: detailSeg2 } };
        }
        fullFetchCount += 1;
        return await new Promise<McpToolResultLike>((resolve) => {
          holdFullResolve = resolve;
        });
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector(`article[data-case-id="${cSeg.caseId}"]`)), '渲染 cSeg');

    env.root.querySelector(`article[data-case-id="${cSeg.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-waiting-ask-option="旧段选项 A1"]')),
      '加载 rev=5/seg=1 旧选项',
    );

    // 打开旧段选项 A1 预览弹窗
    env.root.querySelector('button[data-waiting-ask-option="旧段选项 A1"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')), '打开 rev=5 预览');

    // 触发刷新 -> 增量返回 segment=2 -> 全量重拉在途即必须立即标脏关闭旧预览并隐藏旧选项
    triggerSegJumpAndFailFull = true;
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        fullFetchCount === 1 &&
        holdFullResolve !== null &&
        env.root.querySelector('[data-context-preview-modal="true"]') === null &&
        Boolean(env.root.querySelector('[data-detail-stale="true"]')),
      '全量重拉在途立即关闭旧预览并标脏',
    );

    // 令全量重拉失败：旧预览不可恢复、旧选项仍被隐藏、零挂载与零复制
    holdFullResolve!({ isError: true, structuredContent: { ok: false, error: { code: 'ERR', message: 'full fail' } } });
    holdFullResolve = null;
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-posts-incomplete="true"]')),
      '全量重拉失败后标记 incomplete 且持续阻断旧选项',
    );
    assert.equal(env.root.querySelector('[data-context-preview-modal="true"]'), null);
    assert.equal(env.root.querySelectorAll('button[data-waiting-ask-option]').length, 0);
    assert.equal(contextCalls.length, 0);
    assert.equal(copiedTexts.length, 0);
  } finally {
    cleanup?.();
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete (globalThis as Record<string, unknown>)['navigator'];
    env.restoreGlobals();
  }
});
