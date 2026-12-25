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

function parseHexForTest(hex: string): readonly [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function wcagContrastForTest(hexA: string, hexB: string): number {
  const lum = (hex: string): number => {
    const [r, g, b] = parseHexForTest(hex).map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const la = lum(hexA);
  const lb = lum(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test('applyHostThemeAndStyles 差量清理旧变量、同模式保活 data-theme、翻主题清理、字体增删与亮度/WCAG 对比度派生', () => {
  const doc = new MemDocument();

  // 1. 首次应用 Solarized Light 主题 + 额外自定义变量 + 字体
  applyHostThemeAndStyles(
    {
      theme: 'light',
      styles: {
        variables: {
          '--color-background-primary': '#FAF4E5',
          '--color-ring-primary': '#CB4B16',
          '--color-custom-only-solarized': '#123456',
          '--color-text-secondary': '#586E75',
        },
        css: { fonts: '@font-face { font-family: "SolarizedSans"; }' },
      },
    },
    doc,
  );
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(doc.documentElement.styleProps.get('--color-custom-only-solarized'), '#123456');
  const solarizedFg = doc.documentElement.styleProps.get('--ov-accent-on-solid');
  assert.equal(solarizedFg, '#ffffff');
  assert.ok(wcagContrastForTest('#CB4B16', solarizedFg!) >= 4.5);
  assert.equal(doc.head.childNodes.length, 1);
  assert.equal(doc.getElementById('ovsr-host-fonts')?.textContent, '@font-face { font-family: "SolarizedSans"; }');

  // 2. 同模式切换（Catppuccin Latte）增量仅传 styles 不传 theme：保留 data-theme="light"、清理缺失/置空旧变量、更新字体
  applyHostThemeAndStyles(
    {
      styles: {
        variables: {
          '--color-background-primary': '#EAECF0',
          '--color-ring-primary': '#8839EF',
          '--color-text-secondary': '',
        },
        css: { fonts: '@font-face { font-family: "LatteSans"; }' },
      },
    },
    doc,
  );
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(doc.documentElement.styleProps.has('--color-custom-only-solarized'), false, '缺失旧变量必须 removeProperty');
  assert.equal(doc.documentElement.styleProps.has('--color-text-secondary'), false, '置空旧变量必须 removeProperty');
  assert.equal(doc.documentElement.styleProps.get('--color-ring-primary'), '#8839EF');
  const latteFg = doc.documentElement.styleProps.get('--ov-accent-on-solid');
  assert.equal(latteFg, '#ffffff');
  assert.ok(wcagContrastForTest('#8839EF', latteFg!) >= 4.5);
  assert.equal(doc.head.childNodes.length, 1);
  assert.equal(doc.getElementById('ovsr-host-fonts')?.textContent, '@font-face { font-family: "LatteSans"; }');

  // 3. 置空 styles.css.fonts 移除 #ovsr-host-fonts，且无 styles 局部增量（如容器尺寸变更）不误删现有色板
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': '#EAECF0', '--color-ring-primary': '#8839EF' }, css: { fonts: '   ' } } }, doc);
  assert.equal(doc.head.childNodes.length, 0);
  assert.equal(doc.getElementById('ovsr-host-fonts'), null);

  applyHostThemeAndStyles({ containerDimensions: { width: 1024 } }, doc);
  assert.equal(doc.documentElement.styleProps.get('--color-ring-primary'), '#8839EF');
  assert.equal(doc.documentElement.styleProps.get('--ov-accent-on-solid'), '#ffffff');

  // 重新注入字体后，下一次 styles 省略 css 字段时同样移除旧字体节点
  applyHostThemeAndStyles({ styles: { css: { fonts: '@font-face { font-family: "Tmp"; }' } } }, doc);
  assert.equal(doc.head.childNodes.length, 1);
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': '#F8FAFC', '--color-ring-primary': '#7DD3FC' } } }, doc);
  assert.equal(doc.head.childNodes.length, 0);
  assert.equal(doc.getElementById('ovsr-host-fonts'), null);

  // 4. 浅色/中亮度/深色 --color-ring-primary 全量 WCAG AA (>= 4.5:1) 验证 + 不可解析值安全清理
  const paletteCases = ['#2F71E3', '#CB4B16', '#8839EF', '#7DD3FC', '#FDE047', '#F97316', '#3B82F6', '#16A34A', '#E11D48', '#ffffff', '#000000'];
  for (const hex of paletteCases) {
    applyHostThemeAndStyles({ styles: { variables: { '--color-ring-primary': hex } } }, doc);
    const fg = doc.documentElement.styleProps.get('--ov-accent-on-solid');
    assert.ok(fg && fg.startsWith('#'), `主色 ${hex} 必须派生有效前景色`);
    const ratio = wcagContrastForTest(hex, fg);
    assert.ok(ratio >= 4.5, `主色 ${hex} 与前景 ${fg} 对比度 ${ratio.toFixed(2)} 低于 WCAG AA 4.5:1`);
  }
  // 浅主色应择优深色前景，而非纯白
  applyHostThemeAndStyles({ styles: { variables: { '--color-ring-primary': 'rgb(125 211 252)' } } }, doc);
  assert.equal(doc.documentElement.styleProps.get('--ov-accent-on-solid'), '#0f172a');

  // 不可直接解析值（color-mix / var / 半透明）安全清理 --ov-accent-on-solid 且不抛错
  for (const unparseable of ['color-mix(in srgb, red 50%, blue)', 'var(--host-accent)', 'rgba(0, 0, 0, 0.2)']) {
    applyHostThemeAndStyles({ styles: { variables: { '--color-ring-primary': unparseable } } }, doc);
    assert.equal(doc.documentElement.styleProps.has('--ov-accent-on-solid'), false);
  }

  // 5. theme 翻转但未携带 styles.variables 时清理全部旧宿主变量，避免深/浅色板错配
  applyHostThemeAndStyles(
    {
      theme: 'light',
      styles: { variables: { '--color-background-primary': '#FAF4E5', '--color-ring-primary': '#CB4B16' } },
    },
    doc,
  );
  assert.equal(doc.documentElement.styleProps.get('--color-background-primary'), '#FAF4E5');
  assert.equal(doc.documentElement.styleProps.get('--ov-accent-on-solid'), '#ffffff');

  applyHostThemeAndStyles({ theme: 'dark' }, doc);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(doc.documentElement.styleProps.has('--color-background-primary'), false);
  assert.equal(doc.documentElement.styleProps.has('--color-ring-primary'), false);
  assert.equal(doc.documentElement.styleProps.has('--ov-accent-on-solid'), false);

  // 6. 缺失 theme 或非 light/dark 时按 --color-background-primary 亮度兜底推断，连续无 theme 变更可重新推断，且不同 doc 相互隔离
  const darkInferredDoc = new MemDocument();
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': 'rgb(5, 5, 7)' } } }, darkInferredDoc);
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'dark');

  // 此前为亮度推断主题，继续下发无 theme 且无背景的增量仍保留 dark
  applyHostThemeAndStyles({ styles: { variables: { '--color-ring-primary': '#2F71E3' } } }, darkInferredDoc);
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'dark');

  // 此前为亮度推断主题，后续无 theme 的浅色背景更新必须重新推断翻转至 light
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': '#FAF4E5' } } }, darkInferredDoc);
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(darkInferredDoc.documentElement.style.colorScheme, 'light');

  // 再次无 theme 切回深色背景，仍可重新推断回 dark
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': '#050507' } } }, darkInferredDoc);
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'dark');

  // 一旦宿主显式指定 theme，则后续无 theme 的同模式增量严格保留宿主显式 data-theme
  applyHostThemeAndStyles({ theme: 'dark', styles: { variables: { '--color-background-primary': '#050507' } } }, darkInferredDoc);
  applyHostThemeAndStyles({ styles: { variables: { '--color-background-primary': '#FAF4E5' } } }, darkInferredDoc);
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'dark');

  const lightInferredDoc = new MemDocument();
  applyHostThemeAndStyles({ theme: 'system', styles: { variables: { '--color-background-primary': '#FAF4E5' } } }, lightInferredDoc);
  assert.equal(lightInferredDoc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(darkInferredDoc.documentElement.getAttribute('data-theme'), 'dark');
});

test('attachBoardLifecycle 应对 ext-apps 浅合并缓存：翻主题增量不含 styles 时严禁误重放旧色板', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1200);
  const root = doc.createElement('main') as MemElement & { clientWidth?: number };
  root.setAttribute('id', 'overseer-root');
  root.clientWidth = 1200;

  let cachedCtx: HostContextLike = {
    theme: 'light',
    containerDimensions: { width: 1200 },
    styles: {
      variables: {
        '--color-background-primary': '#FAF4E5',
        '--color-ring-primary': '#CB4B16',
      },
    },
  };
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return {};
    },
    getHostContext() {
      return cachedCtx;
    },
  };

  let disposed = false;
  const state = createInitialBoardState();
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => disposed });
  const cleanup = await attachBoardLifecycle({
    env: { doc, win, root, app },
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
  });

  try {
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
    assert.equal(doc.documentElement.styleProps.get('--color-background-primary'), '#FAF4E5');

    // 模拟 @modelcontextprotocol/ext-apps 浅合并：cachedCtx 仍残留旧浅色 styles，而 delta 仅含 { theme: 'dark' }
    cachedCtx = { ...cachedCtx, theme: 'dark' };
    app.onhostcontextchanged?.({ theme: 'dark' });
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(doc.documentElement.styleProps.has('--color-background-primary'), false);
    assert.equal(doc.documentElement.styleProps.has('--color-ring-primary'), false);
    assert.equal(doc.documentElement.styleProps.has('--ov-accent-on-solid'), false);
    assert.equal(controller.getSnapshot().isWideLayout, true, '容器尺寸仍应从合并缓存保留');

    // 同模式仅发 styles 增量：保留 dark 并写入新色板
    const darkDelta: HostContextLike = {
      styles: { variables: { '--color-background-primary': '#050507', '--color-ring-primary': '#2F71E3' } },
    };
    cachedCtx = { ...cachedCtx, ...darkDelta };
    app.onhostcontextchanged?.(darkDelta);
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(doc.documentElement.styleProps.get('--color-background-primary'), '#050507');
    assert.equal(doc.documentElement.styleProps.get('--ov-accent-on-solid'), '#ffffff');
  } finally {
    cleanup();
  }
});
