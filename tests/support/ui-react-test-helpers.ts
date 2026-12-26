// tests/support/ui-react-test-helpers.ts — React 19 UI 集成测试共享编译桥与夹具构造器（esbuild platform: 'node' 防 MessageChannel 挂起）

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import type { BoardRunProjection } from '@ovsr/protocol/ui';
import type { BoardController, MountBoardOptions } from '@ovsr/ui';

export { makeCase, makeCaseDetail, makePost, makeRun, makeWs } from './ui-fixtures.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_PKG_DIR = path.resolve(__dirname, '..', '..', 'packages', 'ui');

export interface LiveClockLike {
  subscribe(listener: () => void): () => void;
  getNow(): number;
  tick(nowMs?: number): void;
}

export interface CompiledUiRenderers {
  renderBoardApp(controller: BoardController, liveClock?: LiveClockLike): string;
  renderSafeMarkdown(source: string, options?: { maxChars?: number; maxNodes?: number }): string;
  renderDiffViewer(props: {
    run: BoardRunProjection;
    content: string;
    hasMore: boolean;
    sliceLoaded?: boolean;
    loading: boolean;
    totalBytes: number | null;
    loadedBytes: number;
  }): string;
  createLiveClock(initialNowMs?: number): LiveClockLike;
  mountReactBoard(options?: MountBoardOptions): Promise<() => void>;
}

let cachedRenderersPromise: Promise<CompiledUiRenderers> | null = null;

export function loadReactUiRenderers(): Promise<CompiledUiRenderers> {
  if (cachedRenderersPromise) return cachedRenderersPromise;
  cachedRenderersPromise = (async () => {
    const bundled = await esbuild.build({
      stdin: {
        contents: [
          "import { createElement } from 'react';",
          "import { renderToStaticMarkup } from 'react-dom/server';",
          "import { BoardApp } from './src/BoardApp.tsx';",
          "import { SafeMarkdown } from './src/components/SafeMarkdown.tsx';",
          "import { DiffViewer } from './src/components/DiffViewer.tsx';",
          "import { createLiveClock } from './src/components/live-clock.tsx';",
          "import { mountReactBoard } from './src/react-mount.tsx';",
          'export { createLiveClock, mountReactBoard };',
          'export const renderBoardApp = (controller, liveClock) => renderToStaticMarkup(createElement(BoardApp, { controller, liveClock }));',
          'export const renderSafeMarkdown = (source, options) => renderToStaticMarkup(createElement(SafeMarkdown, { source, options }));',
          'export const renderDiffViewer = (props) => renderToStaticMarkup(createElement(DiffViewer, { ...props, onLoadMore: () => {} }));',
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
      define: { 'process.env.NODE_ENV': '"production"' },
      write: false,
    });
    const compiledJs = bundled.outputFiles[0]?.text ?? '';
    assert.ok(compiledJs.length > 0, 'esbuild 应输出 React 19 UI 测试模块');
    const dataUrl = `data:text/javascript;base64,${Buffer.from(compiledJs, 'utf8').toString('base64')}`;
    return (await import(dataUrl)) as CompiledUiRenderers;
  })();
  return cachedRenderersPromise;
}
