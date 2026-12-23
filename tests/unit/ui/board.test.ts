// tests/unit/ui/board.test.ts — @ovsr/ui 宿主协议、生命周期、定时器、断点重排与安全 DOM Markdown 纯内存单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHostThemeAndStyles,
  canUseAuxPane,
  mountBoard,
  toFileUri,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import { renderSafeMarkdown } from '../../../packages/ui/src/markdown.ts';
import { MemDocument, MemElement, MemWindow, findAll } from '../../support/mem-dom.ts';

test('toFileUri / applyHostThemeAndStyles / canUseAuxPane 精确行为', () => {
  assert.equal(toFileUri('W:\\dev\\my repo\\a b#1.ts'), 'file:///W:/dev/my%20repo/a%20b%231.ts');
  assert.equal(toFileUri('/tmp/dir name/file.md'), 'file:///tmp/dir%20name/file.md');
  assert.equal(toFileUri('\\\\filesrv\\share\\doc 1.txt'), 'file://filesrv/share/doc%201.txt');
  assert.equal(toFileUri('file:///C:/already.txt'), 'file:///C:/already.txt');

  const doc = new MemDocument();
  const ctx: HostContextLike = {
    theme: 'dark',
    styles: {
      variables: {
        '--color-background-primary': '#0d1117',
        '--color-text-primary': '#e6edf3',
        ignored: 'nope',
      },
      css: { fonts: '@font-face { font-family: "Demo"; }' },
    },
    availableDisplayModes: ['inline', 'fullscreen'],
  };
  applyHostThemeAndStyles(ctx, doc);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(doc.documentElement.style.colorScheme, 'dark');
  assert.equal(doc.documentElement.styleProps.get('--color-background-primary'), '#0d1117');
  assert.equal(doc.documentElement.styleProps.has('ignored'), false);
  assert.equal(doc.head.childNodes.length, 1);
  assert.equal(canUseAuxPane({}, ctx), true);
  assert.equal(canUseAuxPane({}, { availableDisplayModes: ['inline'] }), false);
});

test('mountBoard 宿主生命周期、主题应用、3s 轮询与可见性刷新、1s 原地耗时更新、>=920px 断点与 cleanup', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(820);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const toolCalls: Array<{ name: string; args: unknown }> = [];
  let hostCtx: HostContextLike = {
    theme: 'light',
    styles: { variables: { '--color-background-primary': '#ffffff' } },
    availableDisplayModes: ['inline', 'fullscreen'],
  };

  const startedAt = new Date(Date.now() - 5_000).toISOString();
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return hostCtx;
    },
    async callServerTool({ name, arguments: args }): Promise<McpToolResultLike> {
      toolCalls.push({ name, args });
      return {
        structuredContent: {
          ok: true,
          data: {
            asOf: new Date().toISOString(),
            runs: [
              {
                id: 'run-live-1',
                runId: 'run-live-1',
                caseId: 'case-live-1',
                segment: 1,
                triggerPostId: null,
                memberId: 'm1',
                workspaceId: 'ws-1',
                adapter: 'agy-acp',
                purpose: 'implement',
                access: 'write',
                instanceId: 'sc-1',
                input: {},
                execution: {},
                binding: {},
                sessionKey: null,
                memoryKey: null,
                turnId: null,
                status: 'running',
                reason: null,
                sendState: 'bound',
                activityText: 'working...',
                result: null,
                createdAt: startedAt,
                startedAt,
                updatedAt: startedAt,
                endedAt: null,
                releasedAt: null,
                projectId: 'p1',
                conversationId: 'conv-1',
                canStop: true,
                hasScene: false,
                canOpenScene: false,
                preview: 'working...',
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
      };
    },
  };

  const cleanup = await mountBoard({ app, root, doc, win });
  // 连接后具备 serverTools，自动拉取完整列表，且仅调用 overseer_board_list
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]!.name, 'overseer_board_list');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

  // 确认注册了 3s 和 1s 两个定时器
  const timerPeriods = [...win.intervals.values()].map((t) => t.ms).sort((a, b) => a - b);
  assert.deepEqual(timerPeriods, [1_000, 3_000]);

  // 隐藏时 3s 轮询不触发；重新可见立即刷新
  doc.visibilityState = 'hidden';
  win.fireIntervals(3_000);
  await Promise.resolve();
  assert.equal(toolCalls.length, 1);

  doc.visibilityState = 'visible';
  doc.dispatch('visibilitychange');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(toolCalls.length, 2);

  // 可见时 3s 轮询正常触发
  win.fireIntervals(3_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(toolCalls.length, 3);

  // 1s 原地更新耗时（无需重绘整个根壳）
  const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
  assert.equal(boardEl.getAttribute('data-layout'), 'narrow');
  win.fireIntervals(1_000);
  const elapsedEl = findAll(root, (el) => el.getAttribute('data-live-elapsed') === startedAt)[0]!;
  assert.ok(elapsedEl.textContent && elapsedEl.textContent.endsWith('s'));

  // 仅跨越 >= 920px 断点才切换 data-layout，同侧 resize 不重复改写
  win.dispatchResize(880);
  assert.equal(boardEl.getAttribute('data-layout'), 'narrow');
  win.dispatchResize(960);
  assert.equal(boardEl.getAttribute('data-layout'), 'wide');

  // onhostcontextchanged 实时切换主题
  hostCtx = { theme: 'dark' };
  app.onhostcontextchanged?.(hostCtx);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');

  // cleanup 标记 disposed、清理双定时器并移除 visibilitychange 与 resize 监听器
  cleanup();
  assert.equal([...win.intervals.values()].every((t) => t.cleared), true);
  assert.equal(doc.listeners.get('visibilitychange')?.length ?? 0, 0);
  assert.equal(win.listeners.get('resize')?.length ?? 0, 0);
  assert.equal(app.ontoolresult, undefined);

  // cleanup 后即使手动触发不再拉取
  win.fireIntervals(3_000);
  await Promise.resolve();
  assert.equal(toolCalls.length, 3);
});

test('markdown.ts 安全纯 DOM 渲染、过滤危险协议链接与超限纯文本降级', () => {
  const doc = new MemDocument();

  const md = [
    '# 标题一',
    '',
    '包含 **粗体**、*斜体*、~~删除~~、`code` 与 [合法链接](https://example.com/a) 和 [危险链接](javascript:alert(1))。',
    '',
    '- 列表项 <script>alert(1)</script>',
    '',
    '```ts',
    'const x = 1;',
    '```',
  ].join('\n');

  const node = renderSafeMarkdown(doc, md) as MemElement;
  assert.equal(node.getAttribute('data-md-fallback'), null);
  const h1 = findAll(node, (el) => el.tagName === 'h1')[0];
  assert.equal(h1?.collectText(), '标题一');

  const links = findAll(node, (el) => el.tagName === 'a');
  assert.equal(links.length, 1, 'javascript: 危险链接必须被拦截降级为纯文本');
  assert.equal(links[0]!.getAttribute('href'), 'https://example.com/a');
  assert.equal(links[0]!.getAttribute('rel'), 'noopener noreferrer');

  // 原始 <script> 文本作为纯文本节点存在，绝不创建 script 元素
  assert.equal(findAll(node, (el) => el.tagName === 'script').length, 0);
  assert.ok(node.collectText().includes('<script>alert(1)</script>'));

  // 超过 maxChars 降级为安全 <pre> 纯文本
  const fallbackChars = renderSafeMarkdown(doc, 'a'.repeat(50), { maxChars: 20 }) as MemElement;
  assert.equal(fallbackChars.getAttribute('data-md-fallback'), 'char_limit');
  assert.equal(findAll(fallbackChars, (el) => el.tagName === 'pre').length, 1);

  // 超过 maxBlocks 降级为安全 <pre> 纯文本
  const manyBlocks = Array.from({ length: 12 }, (_, i) => `段落 ${i}`).join('\n\n');
  const fallbackBlocks = renderSafeMarkdown(doc, manyBlocks, { maxBlocks: 5 }) as MemElement;
  assert.equal(fallbackBlocks.getAttribute('data-md-fallback'), 'block_limit');
});
