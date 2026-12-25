// tests/unit/ui/board.test.ts — @ovsr/ui 宿主协议、fileView 扩展、生命周期、定时器、断点重排与清理纯内存单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHostThemeAndStyles,
  attachBoardLifecycle,
  createBoardController,
  createInitialBoardState,
  openAuxFileView,
  parseMarkdownAst,
  toFileUri,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
  type UiElementLike,
  type UiResizeObserverLike,
} from '@ovsr/ui';
import { MemDocument, MemElement, MemWindow } from '../../support/mem-dom.ts';

test('toFileUri / applyHostThemeAndStyles / openAuxFileView / parseMarkdownAst 精确行为', async () => {
  assert.equal(toFileUri('W:\\dev\\my repo\\a b#1.ts'), 'file:///W:/dev/my%20repo/a%20b%231.ts');
  assert.equal(toFileUri('/tmp/dir name/file.md'), 'file:///tmp/dir%20name/file.md');
  assert.equal(toFileUri('\\\\filesrv\\share\\doc 1.txt'), 'file://filesrv/share/doc%201.txt');
  assert.equal(toFileUri('file:///C:/already.txt'), 'file:///C:/already.txt');

  const doc = new MemDocument();
  const darkCtx: HostContextLike = {
    theme: 'dark',
    styles: {
      variables: {
        '--color-background-primary': '#0d1117',
        '--color-text-primary': '#e6edf3',
        ignored: 'nope',
      },
      css: { fonts: '@font-face { font-family: "Demo"; }' },
    },
  };
  applyHostThemeAndStyles(darkCtx, doc);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(doc.documentElement.style.colorScheme, 'dark');
  assert.equal(doc.documentElement.styleProps.get('color-scheme'), 'dark');
  assert.equal(doc.documentElement.styleProps.get('--color-background-primary'), '#0d1117');
  assert.equal(doc.documentElement.styleProps.has('ignored'), false);
  assert.equal(doc.head.childNodes.length, 1);

  applyHostThemeAndStyles({ theme: 'light', styles: { css: { fonts: '@font-face { font-family: "Demo2"; }' } } }, doc);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(doc.documentElement.style.colorScheme, 'light');
  assert.equal(doc.documentElement.styleProps.get('color-scheme'), 'light');
  assert.equal(doc.head.childNodes.length, 1);

  // openAuxFileView：仅接受绝对路径并走 com.google.antigravity/toggle-aux-pane(fileView)
  const reqCalls: Array<{ method: string; params?: Readonly<Record<string, unknown>> }> = [];
  const okApp: McpAppLike = {
    async request(req) {
      reqCalls.push(req);
      return { opened: true };
    },
  };
  const openedWin = await openAuxFileView(okApp, 'W:\\repo\\report.md');
  assert.deepEqual(openedWin, { opened: true, uri: 'file:///W:/repo/report.md' });
  assert.equal(reqCalls.length, 1);
  assert.equal(reqCalls[0]!.method, 'com.google.antigravity/toggle-aux-pane');
  assert.deepEqual(reqCalls[0]!.params, { tabType: 'fileView', uri: 'file:///W:/repo/report.md' });

  const relRejected = await openAuxFileView(okApp, 'relative/report.md');
  assert.equal(relRejected.opened, false);
  assert.equal(relRejected.uri, null);
  assert.equal(reqCalls.length, 1);

  const noReqRes = await openAuxFileView({}, '/demo/changes.diff');
  assert.equal(noReqRes.opened, false);
  assert.equal(noReqRes.uri, 'file:///demo/changes.diff');

  const isErrApp: McpAppLike = {
    async request() {
      return { isError: true };
    },
  };
  assert.equal((await openAuxFileView(isErrApp, '/demo/report.md')).opened, false);

  const unsupportedApp: McpAppLike = {
    async request() {
      const err = new Error('Method not found') as Error & { code: number };
      err.code = -32601;
      throw err;
    },
  };
  const unsupportedRes = await openAuxFileView(unsupportedApp, '/demo/report.md');
  assert.equal(unsupportedRes.opened, false);
  assert.ok(unsupportedRes.reason?.includes('-32601'));

  // parseMarkdownAst 零 DOM 导出验证
  const ast = parseMarkdownAst('# 标题\n\n[ok](https://example.com) [bad](javascript:alert(1))');
  assert.equal(ast.truncated, false);
  assert.equal(ast.blocks[0]?.kind, 'heading');
});

test('attachBoardLifecycle 宿主生命周期、主题应用、3s 轮询与可见性刷新、1s tick、>=920px 断点、ResizeObserver 与 cleanup', async () => {
  const observerRef: { cb: (() => void) | null } = { cb: null };
  let observedTarget: UiElementLike | null = null;
  let roDisconnected = false;

  class FakeResizeObserver implements UiResizeObserverLike {
    constructor(cb: () => void) {
      observerRef.cb = cb;
    }
    observe(target: UiElementLike): void {
      observedTarget = target;
    }
    disconnect(): void {
      roDisconnected = true;
    }
  }

  const doc = new MemDocument();
  const win = new MemWindow(820) as MemWindow & {
    ResizeObserver?: new (cb: () => void) => UiResizeObserverLike;
  };
  win.ResizeObserver = FakeResizeObserver;
  const root = doc.createElement('main') as MemElement & { clientWidth?: number };
  root.setAttribute('id', 'overseer-root');
  root.clientWidth = 820;

  const toolCalls: Array<{ name: string; args: unknown }> = [];
  let hostCtx: HostContextLike = {
    theme: 'light',
    styles: { variables: { '--color-background-primary': '#ffffff' } },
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

  let disposed = false;
  let extraCleanupCalled = false;
  const tickValues: number[] = [];
  const state = createInitialBoardState();
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => disposed,
  });

  const cleanup = await attachBoardLifecycle({
    env: { doc, win, root, app },
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
    onTick: (nowMs) => {
      tickValues.push(nowMs);
    },
    onCleanupExtra: () => {
      extraCleanupCalled = true;
    },
  });

  // 连接后具备 serverTools，自动拉取完整列表，且仅调用 overseer_board_list
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]!.name, 'overseer_board_list');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(observedTarget, root);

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

  // 1s tick 回调触发
  assert.equal(controller.getSnapshot().isWideLayout, false);
  win.fireIntervals(1_000);
  assert.equal(tickValues.length, 1);
  assert.equal(typeof tickValues[0], 'number');

  // 仅跨越 >= 920px 断点才切换 isWideLayout，同侧 resize 不推进快照版本
  const verBeforeSameSide = controller.getSnapshot().version;
  root.clientWidth = 880;
  win.dispatchResize(880);
  assert.equal(controller.getSnapshot().isWideLayout, false);
  assert.equal(controller.getSnapshot().version, verBeforeSameSide);

  root.clientWidth = 960;
  win.dispatchResize(960);
  assert.equal(controller.getSnapshot().isWideLayout, true);
  assert.ok(controller.getSnapshot().version > verBeforeSameSide);

  // ResizeObserver 跨断点切回窄栏
  root.clientWidth = 640;
  observerRef.cb?.();
  assert.equal(controller.getSnapshot().isWideLayout, false);

  // onhostcontextchanged 实时切换主题
  hostCtx = { theme: 'dark' };
  app.onhostcontextchanged?.(hostCtx);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(doc.documentElement.style.colorScheme, 'dark');

  // cleanup 标记 disposed、清理双定时器、断开 ResizeObserver 并移除监听器
  cleanup();
  assert.equal(disposed, true);
  assert.equal(extraCleanupCalled, true);
  assert.equal(roDisconnected, true);
  assert.equal([...win.intervals.values()].every((t) => t.cleared), true);
  assert.equal(doc.listeners.get('visibilitychange')?.length ?? 0, 0);
  assert.equal(win.listeners.get('resize')?.length ?? 0, 0);
  assert.equal(app.ontoolinput, undefined);
  assert.equal(app.ontoolresult, undefined);
  assert.equal(app.onhostcontextchanged, undefined);

  // cleanup 后即使手动触发不再拉取与 tick
  win.fireIntervals(3_000);
  win.fireIntervals(1_000);
  await Promise.resolve();
  assert.equal(toolCalls.length, 3);
  assert.equal(tickValues.length, 1);
});
