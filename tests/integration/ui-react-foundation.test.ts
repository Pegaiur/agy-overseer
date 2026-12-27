// tests/integration/ui-react-foundation.test.ts — Wave 1B React 19 渲染底座、assertBoardHtmlIsolation 负向门禁与膨胀速率软告警集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild, { type Metafile } from 'esbuild';
import { createBoardController, type BoardController } from '../../packages/ui/src/controller.ts';
import { createInitialBoardState } from '../../packages/ui/src/state-store.ts';
import { buildAll } from '../../scripts/build.ts';
import {
  BOARD_HTML_GROWTH_WARN_BYTES,
  BOARD_HTML_MINIFIED_BASELINE_BYTES,
  BOARD_HTML_SOFT_WARN_BYTES,
  MAX_BOARD_HTML_BYTES,
  assertBoardHtmlIsolation,
  evaluateBoardHtmlSizeAdvisory,
  type BoardHtmlSizeAdvisory,
} from '../../scripts/build-guards.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const UI_PKG_DIR = path.join(REPO_ROOT, 'packages', 'ui');

function makeMinimalBoardFixture(
  inputs: Record<string, string>,
  extraJs = '',
): {
  readonly html: string;
  readonly jsCode: string;
  readonly cssText: string;
  readonly metafile: Metafile;
  readonly readSource: (inputPath: string) => string;
} {
  const cssText = '.ov-board { display: flex; }';
  const jsCode = `(() => { const id = "overseer-root"; const t = "overseer_board_list"; void id; void t; ${extraJs} })();`;
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    `  <style>\n${cssText}\n  </style>`,
    '</head>',
    '<body>',
    '  <main id="overseer-root"></main>',
    `  <script>\n${jsCode}\n  </script>`,
    '</body>',
    '</html>',
  ].join('\n');

  const metaInputs: Metafile['inputs'] = {};
  for (const [key, source] of Object.entries(inputs)) {
    metaInputs[key] = {
      bytes: Buffer.byteLength(source, 'utf8'),
      imports: [],
    };
  }
  const metafile: Metafile = {
    inputs: metaInputs,
    outputs: {},
  };

  return {
    html,
    jsCode,
    cssText,
    metafile,
    readSource: (inputPath: string) => {
      const content = inputs[inputPath];
      if (content === undefined) {
        throw new Error(`测试夹具缺少输入源码：${inputPath}`);
      }
      return content;
    },
  };
}

test('esbuild 内存编译 BoardApp.tsx 并经 react-dom/server 渲染出 data-renderer="react19" 且响应 BoardViewSnapshot 更新', async () => {
  const bundled = await esbuild.build({
    stdin: {
      contents: [
        "import { createElement } from 'react';",
        "import { renderToStaticMarkup } from 'react-dom/server';",
        "import { BoardApp } from './src/BoardApp.tsx';",
        'export function renderBoardAppHtml(controller) {',
        '  return renderToStaticMarkup(createElement(BoardApp, { controller }));',
        '}',
      ].join('\n'),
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
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    write: false,
  });

  const compiledJs = bundled.outputFiles[0]?.text ?? '';
  assert.ok(compiledJs.length > 0, 'esbuild 应成功输出 BoardApp SSR 模块');

  const dataUrl = `data:text/javascript;base64,${Buffer.from(compiledJs, 'utf8').toString('base64')}`;
  const mod = (await import(dataUrl)) as {
    renderBoardAppHtml: (controller: BoardController) => string;
  };

  const state = createInitialBoardState();
  const controller = createBoardController({
    app: {},
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  // 1. 初始快照渲染（验证统一画布外壳、KPI 脉冲条、零 fullscreen 死按钮与零旧宽窄双态属性）
  const initialHtml = mod.renderBoardAppHtml(controller);
  assert.ok(initialHtml.includes('ov-react-root'));
  assert.ok(initialHtml.includes('data-renderer="react19"'));
  assert.ok(initialHtml.includes('data-snapshot-version="0"'));
  assert.ok(initialHtml.includes('data-canvas-stage="true"'));
  assert.equal(initialHtml.includes('data-layout='), false);
  assert.equal(initialHtml.includes('data-narrow-view='), false);
  assert.ok(initialHtml.includes('data-active-count="0"'));
  assert.ok(initialHtml.includes('data-kpi="active-runs"'));
  assert.ok(initialHtml.includes('data-kpi="waiting-cases"'));
  assert.equal(initialHtml.includes('data-action="aux-pane"'), false, '必须彻底移除死 fullscreen/aux-pane 按钮');
  assert.equal(initialHtml.includes('sendMessage'), false, '永久禁止 sendMessage');

  // 2. 通过 controller 推进状态并验证活跃多列网格、4 语义 Tab 与 Diff 披露渲染
  controller.handleBootstrapResult({
    structuredContent: {
      ok: true,
      data: {
        bootstrapOnly: true,
        instanceId: 'inst-react19',
        conversationId: 'conv-react19',
        activeRunCount: 1,
        activeCaseCount: 1,
        waitingCaseCount: 1,
        unresolvedUnknownCount: 1,
        hasConversationContext: false,
        runs: [
          {
            id: 'run-r19-1',
            runId: 'run-r19-1',
            caseId: 'case-r19-1',
            segment: 1,
            triggerPostId: null,
            memberId: 'author',
            workspaceId: 'ws-1',
            adapter: 'agy-acp',
            purpose: 'implement',
            access: 'write',
            instanceId: 'inst-react19',
            input: { model: 'gemini-neon', reasoningEffort: 'high' },
            execution: { model: 'gemini-neon' },
            binding: { requested: { model: 'gemini-neon', reasoningEffort: 'high' } },
            sessionKey: null,
            memoryKey: null,
            turnId: null,
            status: 'running',
            reason: null,
            sendState: 'bound',
            activityText: 'working',
            result: {
              manifest: {
                changed: ['packages/ui/src/controller.ts'],
                added: ['packages/ui/src/untracked.ts'],
                deleted: [],
                addedFiles: [
                  {
                    path: 'packages/ui/src/untracked.ts',
                    frozenPath: 'added/untracked.ts',
                    truncated: false,
                    bytes: 512,
                  },
                ],
                outOfScope: ['scripts/extra.ts'],
                scopeGaps: [
                  {
                    kind: 'rename',
                    oldPath: 'scripts/a.ts',
                    newPath: 'packages/ui/src/a.ts',
                    oldInScope: false,
                    newInScope: true,
                    direction: 'out_to_in',
                    reason: '跨范围重命名裁剪',
                  },
                ],
              },
            },
            createdAt: '2026-12-25T00:00:00.000Z',
            startedAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:01.000Z',
            endedAt: null,
            releasedAt: null,
            projectId: 'proj-1',
            conversationId: 'conv-react19',
            canStop: true,
            hasScene: false,
            canOpenScene: false,
            preview: 'working',
            reportPreview: '| 列 A | 列 B |\n| :--- | ---: |\n| ok | 1 |',
            reportTruncated: false,
            hasReport: true,
            hasDiff: true,
            reportBytes: 120,
            diffBytes: 80,
            reportPath: '/demo/report.md',
            diffPath: '/demo/changes.diff',
            changedCount: 2,
            addedCount: 1,
            deletedCount: 0,
            beforeCount: 0,
            afterCount: 0,
          },
        ],
        cases: [
          {
            caseId: 'case-r19-1',
            template: 'review_loop',
            projectId: 'proj-1',
            projectRoot: '/demo/repo',
            title: 'React 19 协作示例',
            state: 'waiting',
            reason: 'ask_human',
            revision: 2,
            segment: 1,
            waitId: 'w-1',
            remainingRuns: 3,
            blindReviewPending: false,
            blockingBlind: { blocked: false, state: null, solicitPostId: null },
            unresolvedRunIds: ['run-unk-r19'],
            exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
            activeRunCount: 1,
            conversationId: 'conv-react19',
            createdAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:01.000Z',
            closedAt: null,
          },
        ],
        nextCursor: null,
        casesNextCursor: null,
      },
    },
  });

  const updatedHtml = mod.renderBoardAppHtml(controller);
  assert.ok(updatedHtml.includes('data-renderer="react19"'));
  assert.ok(updatedHtml.includes('data-active-grid="true"'));
  assert.ok(updatedHtml.includes('data-active-count="2"'));
  assert.ok(updatedHtml.includes('data-kpi="unresolved-unknown"'));
  assert.ok(updatedHtml.includes('已加载范围'));
  assert.ok(updatedHtml.includes(`data-snapshot-version="${controller.getSnapshot().version}"`));
  assert.ok(controller.getSnapshot().version >= 1);

  // 3. 选中 Case 验证 4 语义 Tab、.ov-case-waiting 与 .ov-case-occupancy
  await controller.selectCase('case-r19-1');
  const caseHtml = mod.renderBoardAppHtml(controller);
  for (const tab of ['overview', 'timeline', 'runs', 'workspace']) {
    assert.ok(caseHtml.includes(`data-case-tab="${tab}"`), `Case 详情应渲染语义 Tab：${tab}`);
  }
  assert.ok(caseHtml.includes('ov-case-waiting'));
  assert.ok(caseHtml.includes('ov-case-occupancy'));

  // 4. 选中 Run 验证 4 语义 Tab、GFM 报告表格与真实协议对象结构 Diff 披露（区分切片未载完 vs 已载完）
  await controller.selectRun('run-r19-1');
  controller.setRunTab('report');
  const runReportHtml = mod.renderBoardAppHtml(controller);
  for (const tab of ['overview', 'report', 'diff', 'workspace']) {
    assert.ok(runReportHtml.includes(`data-run-tab="${tab}"`), `Run 详情应渲染语义 Tab：${tab}`);
  }
  assert.ok(runReportHtml.includes('ov-md-table'), '报告 Tab 应渲染 GFM 表格');

  controller.setRunTab('diff');
  // 4a. 尚未加载切片时区分显示 added-pending-slices 而非误判未入 patch
  const runDiffPendingHtml = mod.renderBoardAppHtml(controller);
  assert.ok(runDiffPendingHtml.includes('manifest 文件数'));
  assert.ok(runDiffPendingHtml.includes('data-diff-disclosure="added-pending-slices"'));
  assert.ok(runDiffPendingHtml.includes('packages/ui/src/untracked.ts'));
  assert.ok(runDiffPendingHtml.includes('data-diff-disclosure="out-of-scope"'));
  assert.ok(runDiffPendingHtml.includes('data-diff-disclosure="scope-gaps"'));
  assert.ok(runDiffPendingHtml.includes('跨范围重命名裁剪'));

  // 4b. 全部切片加载完毕后仍未入 diff.patch 的文件归入 untracked-added
  state.artifactBuffers.set('run-r19-1:diff', {
    kind: 'diff',
    runId: 'run-r19-1',
    content: 'diff --git a/packages/ui/src/controller.ts b/packages/ui/src/controller.ts\n--- a/packages/ui/src/controller.ts\n+++ b/packages/ui/src/controller.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    nextOffset: null,
    totalBytes: 120,
    hasMore: false,
    hidden: false,
    loading: false,
    error: null,
  });
  state.stateVersion += 1;
  const runDiffLoadedHtml = mod.renderBoardAppHtml(controller);
  assert.ok(runDiffLoadedHtml.includes('data-diff-disclosure="untracked-added"'));
  assert.ok(runDiffLoadedHtml.includes('packages/ui/src/untracked.ts'));

  // 5. 去遮罩回归：主列表不再遮罩盲审子 Run 的实时活动文本与预览
  state.caseDetails.set('case-blind-trans', {
    id: 'case-blind-trans',
    caseId: 'case-blind-trans',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: '去遮罩主列表回归',
    state: 'running',
    reason: null,
    revision: 2,
    segment: 1,
    waitId: 'w-bt',
    remainingRuns: 3,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 501 },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 1,
    conversationId: 'conv-react19',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:01.000Z',
    closedAt: null,
    brief: 'brief',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 501,
    posts: [
      {
        id: 501, caseId: 'case-blind-trans', segment: 1, kind: 'solicit', fromMember: 'host',
        toMembers: ['rev'], refPostId: null, sourceRunId: null, requestId: null,
        payload: { independentReview: true, text: '征询' }, receipt: null, createdAt: '2026-12-25T00:00:00.000Z',
      },
    ],
    runs: [{ runId: 'run-trans-child', memberId: 'helper', adapter: 'agy-acp', status: 'running', triggerPostId: 501 }],
    workspaces: [],
  });
  state.runs.push({
    ...state.runs[0]!,
    id: 'run-trans-child',
    runId: 'run-trans-child',
    caseId: 'case-blind-trans',
    triggerPostId: 501,
    activityText: 'DIRECT_BLIND_ACTIVITY_VISIBLE',
    preview: 'DIRECT_BLIND_PREVIEW_VISIBLE',
  });
  state.stateVersion += 1;
  const masterBlindHtml = mod.renderBoardAppHtml(controller);
  assert.ok(masterBlindHtml.includes('DIRECT_BLIND_ACTIVITY_VISIBLE'), '主列表应直出盲审子 Run 实时活动');

  // 6. P1 回归：跳转到未加载详情（加载中/失败态）仍必须保留 Popover 吸顶防失明顶栏与重试按钮，且后台轮询清 errorBanner 时 detailError 不丢失重试按钮
  state.selected = { kind: 'run', id: 'run-missing-404' };
  state.detailAnchorKey = 'run:run-missing-404';
  state.errorBanner = null;
  state.detailError = '加载运行详情失败：NOT_FOUND';
  state.stateVersion += 1;
  const failRunHtml = mod.renderBoardAppHtml(controller);
  assert.ok(failRunHtml.includes('data-popover-bar="true"'));
  assert.ok(failRunHtml.includes('data-action="close-detail"'));
  assert.ok(failRunHtml.includes('重试加载'));
  assert.ok(failRunHtml.includes('待决 1'));

  state.selected = { kind: 'case', id: 'case-missing-404' };
  state.detailAnchorKey = 'case:case-missing-404';
  state.stateVersion += 1;
  const failCaseHtml = mod.renderBoardAppHtml(controller);
  assert.ok(failCaseHtml.includes('data-popover-bar="true"'));
  assert.ok(failCaseHtml.includes('data-action="close-detail"'));
  assert.ok(failCaseHtml.includes('重试加载'));

  // 6b. P1 回归：空补丁加载完毕不误报「尚未加载 Diff 切片」；201 文件超出解析上限时第 201 文件不误报为未追踪新增文件
  const baseRun = state.runs[0]!;
  state.selected = { kind: 'run', id: 'run-diff-edge' };
  state.activeRunTab = 'diff';
  state.detailError = null;
  state.runDetails.set('run-diff-edge', {
    ...baseRun,
    id: 'run-diff-edge',
    runId: 'run-diff-edge',
    caseId: 'case-diff-edge',
    hasDiff: true,
    diffBytes: 0,
    projectRoot: '/demo',
    caseState: 'closed',
    workspace: null,
    result: {
      manifest: {
        addedFiles: [{ path: 'untracked-only.ts', frozenPath: null, truncated: false, bytes: 42 }],
      },
    },
  });
  state.artifactBuffers.set('run-diff-edge:diff', {
    kind: 'diff',
    runId: 'run-diff-edge',
    content: '',
    nextOffset: null,
    totalBytes: 0,
    hasMore: false,
    hidden: false,
    loading: false,
    error: null,
  });
  state.stateVersion += 1;
  const emptyLoadedDiffHtml = mod.renderBoardAppHtml(controller);
  assert.ok(emptyLoadedDiffHtml.includes('data-diff-empty="loaded-empty"'));
  assert.ok(emptyLoadedDiffHtml.includes('data-diff-disclosure="untracked-added"'));
  assert.equal(emptyLoadedDiffHtml.includes('尚未加载 Diff 切片'), false);

  const patch201 = Array.from({ length: 201 }, (_, idx) =>
    `diff --git a/f${idx}.ts b/f${idx}.ts\nnew file mode 100644\n--- /dev/null\n+++ b/f${idx}.ts\n@@ -0,0 +1 @@\n+export const n = ${idx};`,
  ).join('\n');
  state.runDetails.set('run-diff-edge', {
    ...state.runDetails.get('run-diff-edge')!,
    diffBytes: Buffer.byteLength(patch201, 'utf8'),
    result: {
      manifest: {
        addedFiles: [{ path: 'f200.ts', frozenPath: null, truncated: false, bytes: 20 }],
      },
    },
  });
  state.artifactBuffers.set('run-diff-edge:diff', {
    kind: 'diff',
    runId: 'run-diff-edge',
    content: patch201,
    nextOffset: null,
    totalBytes: Buffer.byteLength(patch201, 'utf8'),
    hasMore: false,
    hidden: false,
    loading: false,
    error: null,
  });
  state.stateVersion += 1;
  const cap201Html = mod.renderBoardAppHtml(controller);
  assert.ok(cap201Html.includes('data-diff-disclosure="added-parse-truncated"'));
  assert.equal(cap201Html.includes('data-diff-disclosure="untracked-added"'), false);

  // 7. 偏差回归：项目筛选无 projectRoot 时 Workspaces 抽屉绝不混入其他项目工作区
  state.workspaces = [
    {
      id: 'ws-other-proj',
      checkoutKey: 'ck-other',
      checkoutRoot: '/other/repo',
      repoKey: 'git:/other/repo/.git',
      kind: 'direct',
      baseCommit: 'abc',
      ownerCaseId: 'case-other',
      writerRunId: null,
      lifecycle: {},
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    },
  ];
  state.filters = { ...state.filters, projectId: 'proj-unresolved-root' };
  state.activeDrawer = 'workspaces';
  state.stateVersion += 1;
  const wsUnresolvedHtml = mod.renderBoardAppHtml(controller);
  assert.equal(wsUnresolvedHtml.includes('/other/repo'), false, '未解析 projectRoot 时绝不得混入其他项目工作区');
  assert.ok(wsUnresolvedHtml.includes('该项目根路径尚未解析，暂不混入其他项目工作区'));
});

test('assertBoardHtmlIsolation 负向门禁：拦截自有 .tsx/.ts HTML 注入、非白名单第三方包与开发版 React 运行时', () => {
  // 0. 合规基线放行（react-dom 内部包含 React 自有 innerHTML 路径允许，不含 outerHTML/insertAdjacentHTML）
  const baseline = makeMinimalBoardFixture({
    'packages/ui/src/BoardApp.tsx': 'export function BoardApp() { return <div data-renderer="react19" />; }\n',
    'node_modules/.pnpm/react-dom@19.3.1_react@19.3.1/node_modules/react-dom/cjs/react-dom-client.production.js':
      'function setHtml(node, html) { node.innerHTML = html; }\nexport { setHtml };\n',
  });
  assert.doesNotThrow(() =>
    assertBoardHtmlIsolation(baseline.html, baseline.jsCode, baseline.cssText, baseline.metafile, {
      readSource: baseline.readSource,
    }),
  );

  // 1. 自有 .tsx 含 dangerouslySetInnerHTML 必拒
  const badTsx = makeMinimalBoardFixture({
    'packages/ui/src/Danger.tsx':
      'export function Danger({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} />; }\n',
  });
  assert.throws(
    () =>
      assertBoardHtmlIsolation(badTsx.html, badTsx.jsCode, badTsx.cssText, badTsx.metafile, {
        readSource: badTsx.readSource,
      }),
    /dangerouslySetInnerHTML/,
  );

  // 2. 自有 .ts 含 innerHTML（属性访问 / 下标访问 / 解构 / 静态字符串拼接计算属性）均必拒
  for (const [label, code] of [
    ['属性访问', 'export function bad(el: HTMLElement) { el.innerHTML = "x"; }\n'],
    ['下标访问', 'export function bad(el: Record<string, unknown>) { el["innerHTML"] = "x"; }\n'],
    ['解构访问', 'export function bad(el: { innerHTML: string }) { const { innerHTML } = el; return innerHTML; }\n'],
    ['静态拼接计算键', 'export function bad(el: Record<string, unknown>, html: string) { Object.assign(el, { ["inner" + "HTML"]: html }); }\n'],
  ] as const) {
    const badTs = makeMinimalBoardFixture({ 'packages/ui/src/bad-util.ts': code });
    assert.throws(
      () =>
        assertBoardHtmlIsolation(badTs.html, badTs.jsCode, badTs.cssText, badTs.metafile, {
          readSource: badTs.readSource,
        }),
      /innerHTML/,
      `自有 .ts（${label}）含 innerHTML 必被拦截`,
    );
  }

  // 3. 非白名单 node_modules（含尾段子目录名含 _node_modules 伪装路径）必拒
  for (const badPath of [
    'node_modules/.pnpm/evil-ui@1.0.0/node_modules/evil-ui/index.js',
    'node_modules/.pnpm/bad@1/node_modules/bad/lib/vendor_node_modules/main.js',
  ]) {
    const nonWhitelisted = makeMinimalBoardFixture({
      [badPath]: 'export function inject(el, html) { el.innerHTML = html; }\n',
    });
    assert.throws(
      () =>
        assertBoardHtmlIsolation(
          nonWhitelisted.html,
          nonWhitelisted.jsCode,
          nonWhitelisted.cssText,
          nonWhitelisted.metafile,
          { readSource: nonWhitelisted.readSource },
        ),
      /未授权第三方依赖/,
      `未授权第三方路径必被拦截：${badPath}`,
    );
  }

  // 4. 白名单内非 react-dom 第三方包含 innerHTML 必拒
  const whitelistedNonReactDom = makeMinimalBoardFixture({
    'node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/bad.js':
      'export function bad(el) { el.innerHTML = "boom"; }\n',
  });
  assert.throws(
    () =>
      assertBoardHtmlIsolation(
        whitelistedNonReactDom.html,
        whitelistedNonReactDom.jsCode,
        whitelistedNonReactDom.cssText,
        whitelistedNonReactDom.metafile,
        { readSource: whitelistedNonReactDom.readSource },
      ),
    /第三方包 zod.*innerHTML/,
  );

  // 5. react-dom 若出现 outerHTML 亦必拒
  const reactDomOuterHtml = makeMinimalBoardFixture({
    'node_modules/.pnpm/react-dom@19.3.1_react@19.3.1/node_modules/react-dom/cjs/react-dom-client.production.js':
      'export function bad(el) { el.outerHTML = "<x/>"; }\n',
  });
  assert.throws(
    () =>
      assertBoardHtmlIsolation(
        reactDomOuterHtml.html,
        reactDomOuterHtml.jsCode,
        reactDomOuterHtml.cssText,
        reactDomOuterHtml.metafile,
        { readSource: reactDomOuterHtml.readSource },
      ),
    /outerHTML/,
  );

  // 6. metafile.inputs 含 react-dom-client.development.js 必拒
  const devRuntime = makeMinimalBoardFixture({
    'node_modules/.pnpm/react-dom@19.3.1_react@19.3.1/node_modules/react-dom/cjs/react-dom-client.development.js':
      'export const dev = true;\n',
  });
  assert.throws(
    () =>
      assertBoardHtmlIsolation(
        devRuntime.html,
        devRuntime.jsCode,
        devRuntime.cssText,
        devRuntime.metafile,
        { readSource: devRuntime.readSource },
      ),
    /开发版运行时/,
  );

  // 7. JS 对象属性 `{ node: 1 }` 允许通过（规避 react-dom 压缩误报），真实 `"node:fs"` 字面量/动态导入必拒
  const objectNodeProp = makeMinimalBoardFixture({}, 'const ref = {node: 1, offset: 0}; void ref;');
  assert.doesNotThrow(() =>
    assertBoardHtmlIsolation(
      objectNodeProp.html,
      objectNodeProp.jsCode,
      objectNodeProp.cssText,
      objectNodeProp.metafile,
      { readSource: objectNodeProp.readSource },
    ),
  );
  const nodeBuiltinLeak = makeMinimalBoardFixture({}, 'const mod = "node:fs"; void mod;');
  assert.throws(
    () =>
      assertBoardHtmlIsolation(
        nodeBuiltinLeak.html,
        nodeBuiltinLeak.jsCode,
        nodeBuiltinLeak.cssText,
        nodeBuiltinLeak.metafile,
        { readSource: nodeBuiltinLeak.readSource },
      ),
    /node:/,
  );
  const dynamicNodeTemplate = makeMinimalBoardFixture(
    {},
    'async function bad(m) { return import(`node:${m}`); } void bad;',
  );
  assert.throws(
    () =>
      assertBoardHtmlIsolation(
        dynamicNodeTemplate.html,
        dynamicNodeTemplate.jsCode,
        dynamicNodeTemplate.cssText,
        dynamicNodeTemplate.metafile,
        { readSource: dynamicNodeTemplate.readSource },
      ),
    /不可静态判定|node:/,
  );

  // minified: true 移除小额硬上限并启用非阻塞膨胀速率/体量软告警（按 UTF-8 实际字节计算），仅通用 10 MiB 硬上限阻断
  const baselineAdv = evaluateBoardHtmlSizeAdvisory(BOARD_HTML_MINIFIED_BASELINE_BYTES);
  assert.equal(baselineAdv.level, 'ok');
  assert.deepEqual(baselineAdv.reasons, []);
  const growthAdv = evaluateBoardHtmlSizeAdvisory(
    BOARD_HTML_MINIFIED_BASELINE_BYTES + BOARD_HTML_GROWTH_WARN_BYTES + 1,
  );
  assert.equal(growthAdv.level, 'warn');
  assert.deepEqual(growthAdv.reasons, ['growth_rate']);
  const ceilingAdv = evaluateBoardHtmlSizeAdvisory(BOARD_HTML_SOFT_WARN_BYTES + 1);
  assert.equal(ceilingAdv.level, 'warn');
  assert.deepEqual(ceilingAdv.reasons, ['growth_rate', 'soft_ceiling']);

  const budgetBase = makeMinimalBoardFixture({});
  const baseBytes = Buffer.byteLength(budgetBase.html, 'utf8');
  const warnTargetBytes = BOARD_HTML_MINIFIED_BASELINE_BYTES + BOARD_HTML_GROWTH_WARN_BYTES + 1;
  const padBytes = warnTargetBytes - baseBytes;
  // 使用 3 字节中文字符构造：字符数远低于阈值，但 UTF-8 实际字节数精确触发膨胀速率软告警且不抛出异常
  const cjkCount = Math.floor(padBytes / 3);
  const padRemainder = padBytes - cjkCount * 3;
  const softWarnHtml = budgetBase.html.replace('</head>', `${'中'.repeat(cjkCount)}${'a'.repeat(padRemainder)}</head>`);
  assert.equal(Buffer.byteLength(softWarnHtml, 'utf8'), warnTargetBytes);

  const warnings: BoardHtmlSizeAdvisory[] = [];
  assert.doesNotThrow(() =>
    assertBoardHtmlIsolation(softWarnHtml, budgetBase.jsCode, budgetBase.cssText, budgetBase.metafile, {
      readSource: budgetBase.readSource,
      minified: true,
      onWarning: (adv) => warnings.push(adv),
    }),
  );
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0]?.reasons, ['growth_rate']);

  // minified: false 不触发压缩膨胀软告警；显式 maxBytes 仍可按需硬拦截
  const devWarnings: BoardHtmlSizeAdvisory[] = [];
  assert.doesNotThrow(() =>
    assertBoardHtmlIsolation(softWarnHtml, budgetBase.jsCode, budgetBase.cssText, budgetBase.metafile, {
      readSource: budgetBase.readSource,
      minified: false,
      onWarning: (adv) => devWarnings.push(adv),
    }),
  );
  assert.equal(devWarnings.length, 0);
  assert.throws(
    () =>
      assertBoardHtmlIsolation(softWarnHtml, budgetBase.jsCode, budgetBase.cssText, budgetBase.metafile, {
        readSource: budgetBase.readSource,
        maxBytes: warnTargetBytes - 1,
      }),
    /体积非法/,
  );
});

test('压缩构建 dist/board.html 守住 10 MiB 通用上限、基线膨胀软告警为 ok 且不含开发版运行时', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-b1b-board-budget-'));
  try {
    const built = await buildAll({
      profile: 'release',
      minify: true,
      assembleBundle: false,
      outDir,
    });
    assert.ok(fs.existsSync(built.boardHtmlPath));
    assert.ok(
      built.boardHtmlBytes > 0 && built.boardHtmlBytes < MAX_BOARD_HTML_BYTES,
      `压缩后 dist/board.html 体积 ${built.boardHtmlBytes} B 超出通用 10 MiB 上限`,
    );
    assert.equal(built.boardHtmlAdvisory?.level, 'ok', built.boardHtmlAdvisory?.message ?? '');
    const html = fs.readFileSync(built.boardHtmlPath, 'utf8');
    assert.equal(Buffer.byteLength(html, 'utf8'), built.boardHtmlBytes);
    assert.ok(html.includes('react19'));
    assert.equal(html.includes('.development.js'), false);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
