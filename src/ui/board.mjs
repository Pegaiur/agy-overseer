// AGY Overseer 运行实况观测面板薄入口：装配纯浏览器子模块、宿主连接生命周期与浏览器守卫自动挂载。
import { App } from '@modelcontextprotocol/ext-apps';
import { OVERSEER_VERSION } from '../shared/primitives.mjs';
import {
  applyHostThemeAndStyles,
  canUseAuxPane,
  formatDurationReadable,
  formatTimestampSmart,
  getLocalDateKey,
  isSplitViewport,
  toFileUri,
} from './primitives.mjs';
import { createBoardState } from './state-store.mjs';
import { createBoardController } from './controller.mjs';
import { createRunCardRenderer } from './run-card.mjs';
import { createCaseCardRenderer } from './case-card.mjs';
import { createBoardShell } from './shell.mjs';

export { applyHostThemeAndStyles, canUseAuxPane, toFileUri };

/**
 * 挂载 v4 运行实况与统一委托协作观测面板（支持浏览器与无头单元测试）。
 */
export async function mountBoard({ app, root, doc = document, win = globalThis.window } = {}) {
  const state = createBoardState();
  state.calendarDateKey = getLocalDateKey(Date.now());

  let shell = null;
  const render = () => {
    shell?.render();
  };

  const actions = createBoardController({ app, state, win, render });
  const runCardRenderer = createRunCardRenderer({ doc, state, actions });
  const caseCardRenderer = createCaseCardRenderer({ doc, state, actions });
  shell = createBoardShell({
    root,
    doc,
    win,
    state,
    actions,
    runCardRenderer,
    caseCardRenderer,
  });

  app.ontoolinput = () => {
    if (!state.disposed && !state.snapshot) render();
  };
  app.ontoolresult = (result) => {
    if (!state.disposed) actions.handleToolResult(result);
  };
  app.onhostcontextchanged = (ctx) => {
    if (state.disposed) return;
    state.hostContext = { ...(state.hostContext ?? {}), ...ctx };
    applyHostThemeAndStyles(state.hostContext, doc);
    render();
  };

  const onVisibilityChange = () => {
    if (!state.disposed && (doc.visibilityState ?? 'visible') === 'visible' && state.hasServerTools) {
      void actions.refreshList();
    }
  };
  doc.addEventListener?.('visibilitychange', onVisibilityChange);

  // 仅在跨越 920px 双栏断点时重排，避免拖拽窗口高频重绘
  let lastSplitViewport = isSplitViewport(win);
  const onResize = () => {
    if (state.disposed) return;
    const nextSplit = isSplitViewport(win);
    if (nextSplit !== lastSplitViewport) {
      lastSplitViewport = nextSplit;
      render();
    }
  };
  win?.addEventListener?.('resize', onResize);

  const setInt = win?.setInterval ?? setInterval;
  const clearInt = win?.clearInterval ?? clearInterval;

  // 每 3 秒静默轮询列表
  const pollTimer = setInt(() => {
    if (!state.disposed && (doc.visibilityState ?? 'visible') === 'visible' && state.hasServerTools) {
      void actions.refreshList();
    }
  }, 3000);

  // 每 1 秒原地刷新运行中耗时，并在跨午夜时刷新日期文本（不新增定时器、不丢焦点与展开态）
  const clockTimer = setInt(() => {
    if (state.disposed || !root?.querySelectorAll) return;
    const now = Date.now();
    for (const node of root.querySelectorAll('[data-live-start]')) {
      const startMs = Number(node.getAttribute('data-live-start'));
      if (Number.isFinite(startMs) && startMs > 0) {
        node.textContent = formatDurationReadable(startMs, now);
      }
    }
    const nextDateKey = getLocalDateKey(now);
    if (nextDateKey && nextDateKey !== state.calendarDateKey) {
      state.calendarDateKey = nextDateKey;
      for (const node of root.querySelectorAll('[data-time-ts]')) {
        const ts = Number(node.getAttribute('data-time-ts'));
        const formatted = formatTimestampSmart(ts, now);
        if (formatted) {
          node.textContent = formatted;
        }
      }
    }
  }, 1000);

  render();

  try {
    await app.connect();
    if (!state.disposed) {
      state.connected = true;
      state.hostCapabilities = app.getHostCapabilities?.() ?? {};
      state.hostContext = app.getHostContext?.() ?? {};
      state.hasServerTools = Boolean(state.hostCapabilities?.serverTools);
      applyHostThemeAndStyles(state.hostContext, doc);
      render();
      if (state.hasServerTools) {
        void actions.refreshList();
      }
    }
  } catch {
    if (!state.disposed) {
      state.connected = false;
      state.connectionError = '无法连接到宿主上下文，请重新打开实况面板。';
      render();
    }
  }

  return function cleanup() {
    state.disposed = true;
    clearInt(pollTimer);
    clearInt(clockTimer);
    doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    win?.removeEventListener?.('resize', onResize);
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const mountEl = document.getElementById('overseer-root');
  if (mountEl) {
    const app = new App({ name: 'AGY Overseer', version: OVERSEER_VERSION }, {});
    void mountBoard({ app, root: mountEl, doc: document, win: window });
  }
}
