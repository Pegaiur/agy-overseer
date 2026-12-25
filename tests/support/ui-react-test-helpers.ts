// tests/support/ui-react-test-helpers.ts — React 19 UI 集成测试共享编译桥与夹具构造器（esbuild platform: 'node' 防 MessageChannel 挂起）

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import type { BoardController, MountBoardOptions } from '@ovsr/ui';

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

export function makeRun(
  overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string },
): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    id: overrides.runId, caseId: overrides.caseId ?? 'case-1', segment: 1, triggerPostId: null,
    memberId: 'm1', workspaceId: 'ws-1', adapter: 'agy-acp', purpose: 'implement', access: 'write',
    instanceId: 'sc-1', input: {}, execution: {}, binding: {}, sessionKey: null, memoryKey: null,
    turnId: null, status: 'completed', reason: null, sendState: 'bound', activityText: 'done',
    result: null, createdAt: ts, startedAt: ts, updatedAt: ts, endedAt: ts, releasedAt: ts,
    projectId: 'proj-1', conversationId: 'conv-1', canStop: false, hasScene: true, canOpenScene: true,
    preview: 'preview text', reportPreview: null, reportTruncated: false, hasReport: true, hasDiff: true,
    reportBytes: 128, diffBytes: 64, reportPath: '/demo/report.md', diffPath: '/demo/changes.diff',
    beforeCount: 0, afterCount: 0, ...overrides,
  };
}

export function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    template: 'review_loop', projectId: 'proj-1', projectRoot: '/demo/repo', title: overrides.caseId,
    state: 'waiting', reason: 'ask_human', revision: 2, segment: 1, waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3, blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [], exit: null, activeRunCount: 0, conversationId: 'conv-1',
    createdAt: ts, updatedAt: ts, closedAt: null, ...overrides,
  };
}

export function makeCaseDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'posts' | 'runs' | 'workspaces' | 'brief' | 'members'>> = {},
): BoardCaseDetailProjection {
  return {
    ...base, id: base.caseId, brief: extra.brief ?? 'brief', actorSubject: 'host', config: {},
    members: extra.members ?? [], returnHolds: {}, currentV: 1, currentQ: 10,
    posts: extra.posts ?? [], runs: extra.runs ?? [], workspaces: extra.workspaces ?? [],
  };
}

export function makePost(
  id: number,
  caseId: string,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id, caseId, segment: 1, kind, fromMember: 'rev1', toMembers: null, refPostId: null,
    sourceRunId: null, requestId: null, payload, receipt: null,
    createdAt: '2026-12-25T00:00:00.000Z', ...extra,
  };
}

export function makeWs(
  id: string,
  ownerCaseId: string,
  writerRunId: string | null,
  checkoutRoot = '/demo/repo',
): BoardWorkspaceProjection {
  return {
    id, checkoutKey: `k-${id}`, checkoutRoot, repoKey: `r-${id}`, kind: 'direct', baseCommit: null,
    ownerCaseId, writerRunId, lifecycle: {},
    createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z',
  };
}
