// packages/ui/src/BoardApp.tsx — React 19 根组件（订阅不可变 BoardViewSnapshot，Batch 1B 过渡期托管既有 BoardShell）

import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { BoardController } from './controller.ts';
import type { UiDocumentLike, UiElementLike } from './primitives.ts';
import { createBoardShell, type BoardShell, type BoardShellCallbacks } from './shell.ts';
import type { BoardState } from './state-store.ts';

export interface BoardAppProps {
  readonly controller: BoardController;
  readonly state?: BoardState;
  readonly doc?: UiDocumentLike;
  readonly onShellReady?: (shell: BoardShell | null) => void;
}

function buildShellCallbacks(controller: BoardController): BoardShellCallbacks {
  return {
    onUpdateFilters: (patch) => {
      void controller.updateFilters(patch);
    },
    onRefresh: () => {
      void controller.refreshList();
    },
    onLoadMoreRuns: () => {
      void controller.loadMoreRuns();
    },
    onLoadMoreCases: () => {
      void controller.loadMoreCases();
    },
    onSelectRun: (runId) => {
      void controller.selectRun(runId);
    },
    onSelectCase: (caseId) => {
      void controller.selectCase(caseId);
    },
    onClearSelection: () => {
      controller.clearSelection();
    },
    onStopRun: (runId) => {
      void controller.stopRun(runId);
    },
    onStopCase: (caseId) => {
      void controller.stopCase(caseId);
    },
    onOpenSceneRun: (runId) => {
      void controller.openScene({ runId });
    },
    onOpenSceneCase: (caseId) => {
      void controller.openScene({ caseId });
    },
    onLoadArtifact: (runId, kind, reset) => {
      void controller.loadArtifactSlice(runId, kind, reset);
    },
    onToggleShowAllHistory: () => {
      controller.toggleShowAllHistory();
    },
    onRequestAuxPane: () => {
      void controller.requestAuxPane();
    },
  };
}

/**
 * React 19 看板根组件：
 * - 通过 useSyncExternalStore 订阅不可变 BoardViewSnapshot（支持浏览器与 renderToStaticMarkup）；
 * - Batch 1B 过渡期在 .ov-react-root 根容器内经 ref + useEffect 托管既有 createBoardShell，保持功能零回归；
 * - Wave 2B 将在此组件树内直接替换为完整双形态 JSX 视图。
 */
export function BoardApp({ controller, state, doc, onShellReady }: BoardAppProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<BoardShell | null>(null);
  const lastRenderedVersionRef = useRef<number>(-1);
  const onShellReadyRef = useRef(onShellReady);
  onShellReadyRef.current = onShellReady;

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl || !state) return;

    const targetDoc = doc ?? (hostEl.ownerDocument as unknown as UiDocumentLike);
    const shell = createBoardShell(
      targetDoc,
      hostEl as unknown as UiElementLike,
      buildShellCallbacks(controller),
    );
    shellRef.current = shell;
    lastRenderedVersionRef.current = -1;
    onShellReadyRef.current?.(shell);

    return () => {
      onShellReadyRef.current?.(null);
      shellRef.current = null;
      lastRenderedVersionRef.current = -1;
    };
  }, [controller, state, doc]);

  useEffect(() => {
    if (!state || !shellRef.current) return;
    if (lastRenderedVersionRef.current === snapshot.version) return;
    lastRenderedVersionRef.current = snapshot.version;
    shellRef.current.render(state);
  }, [snapshot, state]);

  return (
    <div
      ref={hostRef}
      className="ov-react-root"
      data-renderer="react19"
      data-snapshot-version={String(snapshot.version)}
      data-layout={snapshot.isWideLayout ? 'wide' : 'narrow'}
      data-scope={snapshot.filters.scope}
      data-view-mode={snapshot.filters.viewMode}
      data-active-count={String(snapshot.lanes.active.length)}
      data-history-count={String(snapshot.lanes.history.length)}
    />
  );
}
