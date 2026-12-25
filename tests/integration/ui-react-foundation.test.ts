// tests/integration/ui-react-foundation.test.ts — Wave 1B React 19 渲染底座、assertBoardHtmlIsolation 负向门禁与 900 KiB 体积预算集成测试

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
import { assertBoardHtmlIsolation } from '../../scripts/build-guards.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const UI_PKG_DIR = path.join(REPO_ROOT, 'packages', 'ui');
const MAX_MINIFIED_BOARD_HTML_BUDGET_BYTES = 900 * 1024; // 900 KiB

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

  // 1. 初始快照渲染
  const initialHtml = mod.renderBoardAppHtml(controller);
  assert.ok(initialHtml.includes('class="ov-react-root"'));
  assert.ok(initialHtml.includes('data-renderer="react19"'));
  assert.ok(initialHtml.includes('data-snapshot-version="0"'));
  assert.ok(initialHtml.includes('data-layout="narrow"'));
  assert.ok(initialHtml.includes('data-active-count="0"'));

  // 2. 通过 controller 推进状态并验证 BoardApp 读取新不可变快照
  controller.syncHostState({ isWideLayout: true });
  controller.handleBootstrapResult({
    structuredContent: {
      ok: true,
      data: {
        bootstrapOnly: true,
        instanceId: 'inst-react19',
        conversationId: 'conv-react19',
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
            input: {},
            execution: {},
            binding: {},
            sessionKey: null,
            memoryKey: null,
            turnId: null,
            status: 'running',
            reason: null,
            sendState: 'bound',
            activityText: 'working',
            result: null,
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
            reportPreview: null,
            reportTruncated: false,
            hasReport: false,
            hasDiff: false,
            reportBytes: 0,
            diffBytes: 0,
            reportPath: null,
            diffPath: null,
            beforeCount: 0,
            afterCount: 0,
          },
        ],
        cases: [],
        nextCursor: null,
        casesNextCursor: null,
      },
    },
  });

  const updatedHtml = mod.renderBoardAppHtml(controller);
  assert.ok(updatedHtml.includes('data-renderer="react19"'));
  assert.ok(updatedHtml.includes('data-layout="wide"'));
  assert.ok(updatedHtml.includes('data-active-count="1"'));
  assert.ok(updatedHtml.includes(`data-snapshot-version="${controller.getSnapshot().version}"`));
  assert.ok(controller.getSnapshot().version >= 2);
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
});

test('压缩构建 dist/board.html 严守 <= 900 KiB 体积预算且不含开发版运行时', async () => {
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
      built.boardHtmlBytes <= MAX_MINIFIED_BOARD_HTML_BUDGET_BYTES,
      `压缩后 dist/board.html 体积 ${built.boardHtmlBytes} B 超出 900 KiB（${MAX_MINIFIED_BOARD_HTML_BUDGET_BYTES} B）预算`,
    );
    const html = fs.readFileSync(built.boardHtmlPath, 'utf8');
    assert.equal(Buffer.byteLength(html, 'utf8'), built.boardHtmlBytes);
    assert.ok(html.includes('react19'));
    assert.equal(html.includes('.development.js'), false);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
