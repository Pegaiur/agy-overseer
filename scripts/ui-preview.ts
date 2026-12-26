// scripts/ui-preview.ts — 基于正式 mountReactBoard 的离线看板原型预览生成器（单文件 HTML，零服务零持久化）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  OVERSEER_VERSION,
  type BoardArtifactSlice,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardListPayload,
  type BoardRunDetailProjection,
  type BoardRunProjection,
  type BoardSceneResult,
  type BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import type {
  HostContextLike,
  McpAppLike,
  McpToolResultLike,
  MountBoardOptions,
  UiDocumentLike,
  UiElementLike,
  UiWindowLike,
} from '@ovsr/ui';
import {
  buildPreviewScenarios,
  type PreviewArtifactBundle,
  type PreviewScenario,
} from './ui-preview-scenarios.ts';
import {
  PREVIEW_THEME_PRESETS,
  type PreviewThemePreset,
} from './ui-preview-themes.ts';

export {
  buildPreviewScenarios,
  PREVIEW_THEME_PRESETS,
  type PreviewArtifactBundle,
  type PreviewScenario,
  type PreviewThemePreset,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_PREVIEW_OUT_PATH = path.join(REPO_ROOT, 'dev-temp', 'board-preview.html');

export interface BuildUiPreviewOptions { readonly outPath?: string; readonly repoRoot?: string; }
export interface BuildUiPreviewResult { readonly outPath: string; readonly htmlBytes: number; readonly scenarioCount: number; }

/** 浏览器端离线预览引导函数（严格零外部自由变量闭包，经 Node 原生擦除后 .toString() 注入 esbuild）。 */
function bootstrapPreviewBrowser(
  mountBoardFn: (options?: MountBoardOptions) => Promise<() => void>,
  scenarios: readonly PreviewScenario[],
  themePresets: readonly PreviewThemePreset[],
  overseerVersion: string,
): void {
  interface PreviewEl extends UiElementLike {
    readonly style?: { setProperty?(n: string, v: string): void; removeProperty?(n: string): string | void; colorScheme?: string; width?: string; maxWidth?: string; background?: string; borderColor?: string };
    closest?(selector: string): UiElementLike | null;
    addEventListener?(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
  }
  interface PreviewDoc extends UiDocumentLike { readonly readyState?: string; getElementById?(id: string): PreviewEl | null; }
  interface PreviewWin extends UiWindowLike { dispatchEvent?(event: unknown): boolean; Event?: new (type: string) => unknown; }
  interface MutableScenario {
    instanceId: string; conversationId: string; hasConversationContext: boolean;
    activeRunCount: number; activeCaseCount: number; waitingCaseCount: number; unresolvedUnknownCount: number;
    workers: Readonly<Record<string, unknown>>[]; workersStatus: string; workspaces: BoardWorkspaceProjection[];
    runPages: BoardRunProjection[][]; casePages: BoardCompactCaseProjection[][];
    runDetails: Record<string, BoardRunDetailProjection>; caseDetails: Record<string, BoardCaseDetailProjection>;
    artifacts: Record<string, PreviewArtifactBundle>; staleControlCases: string[];
    failOnFilterOrRefresh?: boolean; workerWarnings?: string[];
  }

  const g = globalThis as unknown as { readonly document?: PreviewDoc; readonly window?: PreviewWin };
  const doc = g.document;
  const win = g.window;
  if (!doc || !win || scenarios.length === 0 || themePresets.length === 0) return;

  const start = (): void => {
    const barHost = doc.getElementById?.('preview-topbar');
    const stageEl = doc.getElementById?.('preview-stage');
    const rootEl = doc.getElementById?.('overseer-root');
    if (!barHost || !stageEl || !rootEl) return;

    let activeScenarioId = scenarios[0]!.id;
    let activePresetId = themePresets[0]!.id;
    let activeWidthPx = 1280;
    let activeContextMode: 'aux_pane' | 'global' = 'aux_pane';
    let currentCleanup: (() => void) | null = null;
    let currentApp: McpAppLike | null = null;
    let mountPromise: Promise<(() => void) | null> | null = null;
    let mountToken = 0;
    let manualRefreshPending = false;

    const getActivePreset = (): PreviewThemePreset =>
      themePresets.find((p) => p.id === activePresetId) ?? themePresets[0]!;

    const getHostContext = (): HostContextLike => {
      const preset = getActivePreset();
      return {
        theme: preset.theme,
        styles: { variables: preset.variables },
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
        containerDimensions: { width: activeWidthPx, maxWidth: activeWidthPx },
      };
    };
    const el = (tag: string, attrs: Readonly<Record<string, string>>, text?: string): PreviewEl => {
      const node = doc.createElement(tag) as PreviewEl;
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const makeBtn = (attrs: Readonly<Record<string, string>>, text: string, onClick: () => void): PreviewEl => {
      const btn = el('button', { type: 'button', class: 'ov-preview-btn', ...attrs }, text);
      btn.addEventListener?.('click', onClick);
      return btn;
    };

    const createScenarioApp = (scenario: PreviewScenario): McpAppLike => {
      const cloned = JSON.parse(JSON.stringify(scenario)) as MutableScenario;
      const staleFired = new Set<string>();
      let errorLatched: { readonly code: string; readonly message: string } | null = null;
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const okRes = (data: unknown): McpToolResultLike => ({ structuredContent: { ok: true, data } });
      const errRes = (code: string, message: string): McpToolResultLike => ({ structuredContent: { ok: false, error: { code, message } } });

      const runStatusSet = new Set(['starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown']);
      const caseStateSet = new Set(['running', 'waiting', 'closed']);
      const runPageSize = Math.max(1, cloned.runPages[0]?.length ?? 30);
      const casePageSize = Math.max(1, cloned.casePages[0]?.length ?? 30);

      const filterRuns = (list: readonly BoardRunProjection[], a: Readonly<Record<string, unknown>>): BoardRunProjection[] => {
        const raw = typeof a['status'] === 'string' && a['status'].length > 0 ? a['status'] : null;
        const runStatus = raw && runStatusSet.has(raw) ? raw : null;
        return list.filter(
          (r) =>
            (a['scope'] !== 'conversation' || r.conversationId === cloned.conversationId) &&
            (!a['projectId'] || r.projectId === a['projectId']) &&
            (!a['adapter'] || r.adapter === a['adapter']) &&
            (!runStatus || r.status === runStatus),
        );
      };
      const filterCases = (list: readonly BoardCompactCaseProjection[], a: Readonly<Record<string, unknown>>): BoardCompactCaseProjection[] => {
        const raw = typeof a['status'] === 'string' && a['status'].length > 0 ? a['status'] : null;
        const caseState = raw && caseStateSet.has(raw) ? raw : null;
        return list.filter(
          (c) =>
            (a['scope'] !== 'conversation' || c.conversationId === cloned.conversationId) &&
            (!a['projectId'] || c.projectId === a['projectId']) &&
            (!caseState || c.state === caseState),
        );
      };
      const findRun = (id: string): BoardRunProjection | null => cloned.runPages.flatMap((p) => p).find((r) => r.runId === id) ?? null;
      const findCase = (id: string): BoardCompactCaseProjection | null => cloned.casePages.flatMap((p) => p).find((c) => c.caseId === id) ?? null;
      const isLinkedBlindRun = (r: BoardRunProjection): boolean => {
        const parent = findCase(r.caseId);
        return Boolean(parent?.blockingBlind?.blocked && typeof r.triggerPostId === 'number' && r.triggerPostId === parent.blockingBlind.solicitPostId);
      };
      const maskBlindRun = <T extends BoardRunProjection>(r: T): T => ({
        ...r, caseTitle: null, hidden: true, blindPending: true, visibilityReason: 'blind_review_pending',
        preview: null, reportPreview: null, reportPath: null, diffPath: null, canOpenScene: false,
      });
      const guardListRuns = (runs: readonly BoardRunProjection[], returnedCaseIds: ReadonlySet<string>): BoardRunProjection[] =>
        runs.map((r) => (isLinkedBlindRun(r) && !returnedCaseIds.has(r.caseId) ? maskBlindRun(r) : r));
      const slicePage = <T>(items: readonly T[], pageIdx: number, size: number, prefix: string) => {
        const startIdx = Math.max(0, pageIdx) * size;
        const endIdx = startIdx + size;
        return { page: items.slice(startIdx, endIdx), nextCursor: endIdx < items.length ? `${prefix}${pageIdx + 2}` : null };
      };
      const patchPages = <T>(pages: T[][], pred: (x: T) => boolean, next: T): void => {
        for (const p of pages) { const i = p.findIndex(pred); if (i >= 0) p[i] = next; }
      };
      const listOk = (
        nowIso: string, runs: BoardRunProjection[], cases: BoardCompactCaseProjection[],
        nextCursor: string | null, casesNextCursor: string | null, warnings?: readonly string[],
        includeCatalog = true, totalRunCount?: number, totalCaseCount?: number,
      ): McpToolResultLike =>
        okRes({
          instanceId: cloned.instanceId, conversationId: cloned.conversationId || null, asOf: nowIso,
          runs, cases, nextCursor, casesNextCursor,
          activeRunCount: cloned.activeRunCount, activeCaseCount: cloned.activeCaseCount,
          waitingCaseCount: cloned.waitingCaseCount, unresolvedUnknownCount: cloned.unresolvedUnknownCount,
          ...(typeof totalRunCount === 'number' ? { totalRunCount } : {}),
          ...(typeof totalCaseCount === 'number' ? { totalCaseCount } : {}),
          hasConversationContext: cloned.hasConversationContext,
          ...(includeCatalog
            ? {
                workspaces: cloned.workspaces,
                workers: cloned.workers,
                workersStatus: cloned.workersStatus,
                workerWarnings: warnings ?? [],
              }
            : {}),
        } satisfies BoardListPayload);

      return {
        async connect() { return { preview: true }; },
        getHostCapabilities() {
          return activeContextMode === 'aux_pane'
            ? { serverTools: {}, updateModelContext: {} }
            : { serverTools: {} };
        },
        getHostContext,
        async updateModelContext(params) {
          const blocks = Array.isArray(params?.content) ? params.content : [];
          if (blocks.length === 0) {
            hintEl.textContent = '[模拟宿主 updateModelContext] 已显式清除对话上下文（content: []）。';
          } else {
            const first = blocks[0];
            const label = first?._meta?.['com.google.antigravity/ui']?.label ?? '未命名胶囊';
            hintEl.textContent = `[模拟宿主 updateModelContext] 已挂载上下文胶囊：${label}`;
          }
          return { ok: true };
        },
        async request(req) {
          if (req.method === 'com.google.antigravity/toggle-aux-pane') {
            const uri = typeof req.params?.['uri'] === 'string' ? req.params['uri'] : '';
            hintEl.textContent = `[模拟宿主 toggle-aux-pane(fileView)] 已响应打开请求：${uri}`;
            return { opened: true, uri };
          }
          const err = new Error(`Method not found (-32601): ${req.method}`) as Error & { code: number };
          err.code = -32601;
          throw err;
        },
        async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
          const args = rawArgs ?? {};
          const nowIso = new Date().toISOString();

          if (name === 'overseer_board_list') {
            const includeCatalog = args['includeCatalog'] !== false;
            const hasFilter = (typeof args['scope'] === 'string' && args['scope'] !== 'all') || Boolean(args['adapter'] || args['status'] || args['projectId'] || args['threadId']);
            if (cloned.failOnFilterOrRefresh) {
              if (hasFilter) {
                errorLatched = { code: 'PREVIEW_FILTER_FAILED', message: '模拟服务端筛选查询失败（点击「重置状态」可恢复空态）' };
                return errRes(errorLatched.code, errorLatched.message);
              }
              if (manualRefreshPending) {
                manualRefreshPending = false;
                errorLatched = { code: 'PREVIEW_REFRESH_FAILED', message: '模拟服务端离线，刷新看板列表失败（点击「重置状态」可恢复空态）' };
                return errRes(errorLatched.code, errorLatched.message);
              }
              return errorLatched ? errRes(errorLatched.code, errorLatched.message) : listOk(nowIso, [], [], null, null, cloned.workerWarnings, includeCatalog, 0, 0);
            }
            const matchedRuns = filterRuns(cloned.runPages.flatMap((p) => p), args);
            const matchedCases = filterCases(cloned.casePages.flatMap((p) => p), args);
            if (typeof args['cursor'] === 'string') {
              const { page, nextCursor } = slicePage(matchedRuns, Number(args['cursor'].replace('runs-page-', '')) - 1, runPageSize, 'runs-page-');
              return listOk(nowIso, guardListRuns(page, new Set()), [], nextCursor, null, undefined, includeCatalog, matchedRuns.length, matchedCases.length);
            }
            if (typeof args['casesCursor'] === 'string') {
              const { page, nextCursor } = slicePage(matchedCases, Number(args['casesCursor'].replace('cases-page-', '')) - 1, casePageSize, 'cases-page-');
              return listOk(nowIso, [], page, null, nextCursor, undefined, includeCatalog, matchedRuns.length, matchedCases.length);
            }
            const rFirst = slicePage(matchedRuns, 0, runPageSize, 'runs-page-');
            const cFirst = slicePage(matchedCases, 0, casePageSize, 'cases-page-');
            return listOk(nowIso, guardListRuns(rFirst.page, new Set(cFirst.page.map((c) => c.caseId))), cFirst.page, rFirst.nextCursor, cFirst.nextCursor, cloned.workerWarnings, includeCatalog, matchedRuns.length, matchedCases.length);
          }

          if (name === 'overseer_board_detail') {
            const artifactKind = args['artifactKind'];
            if (artifactKind === 'report' || artifactKind === 'diff') {
              const runId = typeof args['runId'] === 'string' ? args['runId'] : '';
              const targetRun = cloned.runDetails[runId] ?? findRun(runId);
              if (!targetRun) return errRes('NOT_FOUND', `未找到运行：${runId}`);
              const isBlind = Boolean(targetRun.hidden || targetRun.blindPending || targetRun.visibilityReason === 'blind_review_pending' || isLinkedBlindRun(targetRun));
              if (isBlind) return okRes({ kind: artifactKind, runId, hidden: true, blindPending: true, offset: null, nextOffset: null, totalBytes: null, hasMore: false, content: null } satisfies BoardArtifactSlice);
              const bytes = encoder.encode(cloned.artifacts[runId]?.[artifactKind] ?? '');
              const totalBytes = bytes.byteLength;
              const startOffset = Math.max(0, Math.min(totalBytes, typeof args['offset'] === 'number' ? Math.floor(args['offset']) : 0));
              const endOffset = Math.min(totalBytes, startOffset + Math.max(1, typeof args['limit'] === 'number' ? Math.floor(args['limit']) : 32768));
              const hasMore = endOffset < totalBytes;
              return okRes({ kind: artifactKind, runId, hidden: false, blindPending: false, offset: startOffset, nextOffset: hasMore ? endOffset : null, totalBytes, hasMore, content: decoder.decode(bytes.subarray(startOffset, endOffset)) } satisfies BoardArtifactSlice);
            }
            if (typeof args['runId'] === 'string') {
              const runId = args['runId'];
              const resolved = cloned.runDetails[runId] ?? (() => {
                const compact = findRun(runId);
                return compact ? ({ ...compact, projectRoot: '/demo-workspace/overseer-demo', caseState: 'running', workspace: null } satisfies BoardRunDetailProjection) : null;
              })();
              if (!resolved) return errRes('NOT_FOUND', `未找到运行详情：${runId}`);
              const needMask = Boolean(resolved.hidden || resolved.blindPending || resolved.visibilityReason === 'blind_review_pending' || isLinkedBlindRun(resolved));
              return okRes(needMask ? maskBlindRun(resolved) : resolved);
            }
            if (typeof args['caseId'] === 'string') {
              const caseId = args['caseId'];
              const detail = cloned.caseDetails[caseId];
              if (detail) {
                const afterId = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : null;
                const limit = typeof args['limit'] === 'number' && args['limit'] > 0 ? Math.floor(args['limit']) : 500;
                const posts = (afterId !== null ? detail.posts.filter((p) => p.id > afterId) : detail.posts).slice(0, limit);
                return okRes({ ...detail, posts });
              }
              const compact = findCase(caseId);
              return compact ? okRes({ ...compact, id: compact.caseId, brief: compact.title, actorSubject: 'demo-host', config: {}, members: [], returnHolds: {}, currentV: 1, currentQ: 0, posts: [], runs: [], workspaces: [] } satisfies BoardCaseDetailProjection) : errRes('NOT_FOUND', `未找到协作详情：${caseId}`);
            }
            return errRes('INVALID_ARGUMENT', '缺少 runId 或 caseId。');
          }

          if (name === 'overseer_stop') {
            if (typeof args['caseId'] === 'string') {
              const caseId = args['caseId'];
              const expectedRev = typeof args['expectedRevision'] === 'number' ? args['expectedRevision'] : null;
              const target = findCase(caseId);
              if (!target) return errRes('NOT_FOUND', `未找到协作：${caseId}`);
              if (target.state === 'closed') return okRes({ caseId, stopped: true, revision: target.revision });
              const firstStale = cloned.staleControlCases.includes(caseId) && !staleFired.has(caseId);
              if (firstStale || (expectedRev !== null && expectedRev !== target.revision)) {
                staleFired.add(caseId);
                const bumpedRev = target.revision + 1;
                const updated: BoardCompactCaseProjection = { ...target, revision: bumpedRev, updatedAt: nowIso, exit: target.exit ? { ...target.exit, revision: bumpedRev } : target.exit };
                patchPages(cloned.casePages, (c) => c.caseId === caseId, updated);
                const detail = cloned.caseDetails[caseId];
                if (detail) {
                  const nextId = detail.posts.length > 0 ? detail.posts[detail.posts.length - 1]!.id + 1 : 1;
                  cloned.caseDetails[caseId] = { ...detail, ...updated, posts: [...detail.posts, { id: nextId, caseId, segment: detail.segment, kind: 'system', fromMember: null, toMembers: null, refPostId: null, sourceRunId: null, requestId: null, receipt: null, createdAt: nowIso, payload: { text: `服务端版本已推进至 rev=${bumpedRev}（模拟并发 STALE_CONTROL 冲突同步）。` } }] };
                }
                return errRes('STALE_CONTROL', `协作版本已推进至 rev=${bumpedRev}，请确认后再手动停止。`);
              }
              const nextRev = target.revision + 1;
              const stopped: BoardCompactCaseProjection = {
                ...target, state: 'waiting', reason: 'interrupted_by_user', revision: nextRev, activeRunCount: 0, updatedAt: nowIso,
                exit: { class: 'interrupted', reason: 'interrupted_by_user', segment: target.segment, revision: nextRev, activeRunCount: 0, unresolvedRunIds: target.unresolvedRunIds, suggestedActions: target.unresolvedRunIds.length > 0 ? ['release', 'close'] : ['resume', 'close'] },
              };
              patchPages(cloned.casePages, (c) => c.caseId === caseId, stopped);
              if (cloned.caseDetails[caseId]) cloned.caseDetails[caseId] = { ...cloned.caseDetails[caseId]!, ...stopped };
              return okRes({ caseId, stopped: true, revision: nextRev });
            }
            if (typeof args['runId'] === 'string') {
              const runId = args['runId'];
              const target = findRun(runId);
              if (!target) return errRes('NOT_FOUND', `未找到运行：${runId}`);
              const stoppedRun: BoardRunProjection = { ...target, status: 'cancelled', reason: 'cancelled_by_preview', canStop: false, endedAt: nowIso, updatedAt: nowIso };
              patchPages(cloned.runPages, (r) => r.runId === runId, stoppedRun);
              if (cloned.runDetails[runId]) cloned.runDetails[runId] = { ...cloned.runDetails[runId]!, ...stoppedRun };
              const parentDetail = cloned.caseDetails[target.caseId];
              if (parentDetail) cloned.caseDetails[target.caseId] = { ...parentDetail, runs: parentDetail.runs.map((r) => (r.runId === runId ? { ...r, status: 'cancelled', canStop: false, endedAt: nowIso, updatedAt: nowIso } : r)) };
              return okRes({ runId, stopped: true });
            }
            return errRes('INVALID_ARGUMENT', '缺少 stop 目标。');
          }

          if (name === 'overseer_open_scene') {
            const targetId = typeof args['runId'] === 'string' ? args['runId'] : typeof args['caseId'] === 'string' ? args['caseId'] : 'demo-target';
            return okRes({ scene: { kind: 'worktree', opened: true, label: '离线预览工作现场', copyId: targetId, fallback: `/demo-workspace/worktrees/${targetId}` } satisfies BoardSceneResult });
          }
          return errRes('UNKNOWN_TOOL', `不支持的看板工具：${name}`);
        },
      };
    };

    const syncTopbarUi = (): void => {
      scenarioSelect.value = activeScenarioId;
      for (const [id, btn] of scenarioBtns.entries()) btn.setAttribute('aria-pressed', String(id === activeScenarioId));
      for (const [id, btn] of themeBtns.entries()) btn.setAttribute('aria-pressed', String(id === activePresetId));
      wideBtn.setAttribute('aria-pressed', String(activeWidthPx >= 920));
      narrowBtn.setAttribute('aria-pressed', String(activeWidthPx < 920));
      auxCtxBtn.setAttribute('aria-pressed', String(activeContextMode === 'aux_pane'));
      globalCtxBtn.setAttribute('aria-pressed', String(activeContextMode === 'global'));
      const scHint = scenarios.find((s) => s.id === activeScenarioId)?.hint ?? '';
      const preset = getActivePreset();
      hintEl.textContent = `[主题：${preset.description}] ${scHint}`;
    };

    const applyContextMode = (mode: 'aux_pane' | 'global'): void => {
      activeContextMode = mode;
      syncTopbarUi();
      currentApp?.onhostcontextchanged?.({ containerDimensions: { width: activeWidthPx, maxWidth: activeWidthPx } });
    };

    const applyThemePreset = (presetId: string): void => {
      const prevPreset = getActivePreset();
      const nextPreset = themePresets.find((p) => p.id === presetId) ?? themePresets[0]!;
      activePresetId = nextPreset.id;
      const sameMode = prevPreset.theme === nextPreset.theme;
      // 严格仿真 Antigravity 实机增量：同模式预设切换仅传 styles（省略 theme），跨模式切换传 theme + styles
      const delta: HostContextLike = sameMode
        ? { styles: { variables: nextPreset.variables } }
        : { theme: nextPreset.theme, styles: { variables: nextPreset.variables } };
      syncTopbarUi();
      currentApp?.onhostcontextchanged?.(delta);
    };

    const applyWidth = (widthPx: number): void => {
      activeWidthPx = widthPx;
      if (stageEl.style) {
        stageEl.style.width = `min(100%, ${widthPx}px)`;
        stageEl.style.maxWidth = '100%';
      }
      stageEl.setAttribute('data-preview-width', String(widthPx));
      syncTopbarUi();
      if (typeof win.dispatchEvent === 'function' && typeof win.Event === 'function') win.dispatchEvent(new win.Event('resize'));
      currentApp?.onhostcontextchanged?.({ containerDimensions: { width: activeWidthPx, maxWidth: activeWidthPx } });
    };

    const mountScenario = async (scenarioId: string): Promise<void> => {
      const scenario = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0]!;
      activeScenarioId = scenario.id;
      manualRefreshPending = false;
      syncTopbarUi();
      const token = ++mountToken;
      if (mountPromise) {
        try { const prev = await mountPromise; if (prev) prev(); } catch { /* 忽略前次挂载异常 */ }
        mountPromise = null;
      }
      if (currentCleanup) { currentCleanup(); currentCleanup = null; }
      if (token !== mountToken) return;

      const app = createScenarioApp(scenario);
      currentApp = app;
      const pending = mountBoardFn({ app, root: rootEl, doc, win });
      mountPromise = pending;
      const cleanup = await pending;
      if (token !== mountToken) { cleanup(); return; }
      mountPromise = null;
      currentCleanup = cleanup;
    };

    rootEl.addEventListener?.('click', (ev: unknown) => {
      const target = ev && typeof ev === 'object' ? (ev as { readonly target?: PreviewEl | null }).target : null;
      if (target?.closest?.('[data-action="refresh"]')) manualRefreshPending = true;
    }, true);

    const topRow = el('div', { class: 'ov-preview-row' });
    const titleGroup = el('div', { class: 'ov-preview-brand' });
    titleGroup.appendChild(el('strong', {}, 'OVSR 看板离线原型预览'));
    titleGroup.appendChild(el('span', { class: 'ov-preview-tag' }, `v${overseerVersion} · React 19`));
    topRow.appendChild(titleGroup);

    const scenarioSelect = el('select', { class: 'ov-preview-select', 'aria-label': '选择预览场景', 'data-preview-control': 'scenario-select' });
    const scenarioBtns = new Map<string, PreviewEl>();
    const scenarioBar = el('div', { class: 'ov-preview-scenarios' });
    for (const sc of scenarios) {
      scenarioSelect.appendChild(el('option', { value: sc.id }, sc.label));
      const btn = makeBtn({ 'data-preview-scenario': sc.id }, sc.label, () => { void mountScenario(sc.id); });
      scenarioBtns.set(sc.id, btn);
      scenarioBar.appendChild(btn);
    }
    scenarioSelect.addEventListener?.('change', () => { void mountScenario(scenarioSelect.value ?? scenarios[0]!.id); });

    const themeBtns = new Map<string, PreviewEl>();
    const themeBar = el('div', { class: 'ov-preview-themes', role: 'group', 'aria-label': 'Antigravity 宿主主题预设' });
    for (const preset of themePresets) {
      const attrs: Record<string, string> = {
        'data-preview-theme-preset': preset.id,
        'data-preview-theme-mode': preset.theme,
        title: preset.description,
      };
      if (preset.legacyThemeAttr) {
        attrs['data-preview-theme'] = preset.legacyThemeAttr;
      }
      const btn = makeBtn(attrs, '', () => applyThemePreset(preset.id));
      const swatch = el('span', { class: 'ov-preview-swatch', 'aria-hidden': 'true' });
      swatch.style?.setProperty?.('background', preset.bgSwatch);
      swatch.style?.setProperty?.('border-color', preset.accentSwatch);
      const accentDot = el('span', { class: 'ov-preview-swatch-dot' });
      accentDot.style?.setProperty?.('background', preset.accentSwatch);
      swatch.appendChild(accentDot);
      btn.appendChild(swatch);
      btn.appendChild(el('span', {}, preset.label));
      themeBtns.set(preset.id, btn);
      themeBar.appendChild(btn);
    }

    const wideBtn = makeBtn({ 'data-preview-width-btn': '1280' }, '宽屏 1280px', () => applyWidth(1280));
    const narrowBtn = makeBtn({ 'data-preview-width-btn': '420' }, '窄栏 420px', () => applyWidth(420));
    const auxCtxBtn = makeBtn({ 'data-preview-context-mode': 'aux_pane' }, 'aux_pane (可挂载)', () => applyContextMode('aux_pane'));
    const globalCtxBtn = makeBtn({ 'data-preview-context-mode': 'global' }, 'global (仅复制)', () => applyContextMode('global'));
    const resetBtn = makeBtn({ 'data-preview-action': 'reset' }, '重置状态', () => { void mountScenario(activeScenarioId); });
    const controlsGroup = el('div', { class: 'ov-preview-actions' });
    for (const ctrl of [scenarioSelect, wideBtn, narrowBtn, auxCtxBtn, globalCtxBtn, resetBtn]) controlsGroup.appendChild(ctrl);
    topRow.appendChild(controlsGroup);

    const hintEl = el('p', { class: 'ov-preview-hint', 'data-preview-hint': 'true' }, '');
    barHost.replaceChildren(topRow, themeBar, scenarioBar, hintEl);
    applyWidth(activeWidthPx);
    void mountScenario(activeScenarioId);
  };

  if (doc.readyState === 'loading') doc.addEventListener?.('DOMContentLoaded', start);
  else start();
}

const serializeSafeJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const escapeInlineCss = (cssText: string): string => cssText.replace(/<\/style/gi, '<\\/style');
const escapeInlineJs = (jsCode: string): string => jsCode.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

const PREVIEW_CHROME_CSS = [
  '.ov-preview-shell { min-height: 100vh; display: flex; flex-direction: column; background: var(--ov-bg); }',
  '.ov-preview-topbar { position: sticky; top: 0; z-index: 30; padding: 10px 14px; border-bottom: 1px solid var(--ov-border); background: var(--ov-surface); display: flex; flex-direction: column; gap: 8px; }',
  '.ov-preview-row, .ov-preview-brand, .ov-preview-actions, .ov-preview-themes, .ov-preview-scenarios { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
  '.ov-preview-row { justify-content: space-between; }',
  '.ov-preview-tag { font-size: 0.76rem; font-family: var(--ov-font-mono); color: var(--ov-text-muted); }',
  '.ov-preview-btn, .ov-preview-select { font: inherit; font-size: 0.82rem; padding: 4px 9px; border-radius: 7px; border: 1px solid var(--ov-border); background: var(--ov-surface-alt); color: var(--ov-text); cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }',
  '.ov-preview-btn[aria-pressed="true"] { border-color: var(--ov-accent); background: var(--ov-accent-bg); color: var(--ov-accent-text); font-weight: 600; }',
  '.ov-preview-swatch { width: 14px; height: 14px; border-radius: 999px; border: 2px solid var(--ov-border); display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }',
  '.ov-preview-swatch-dot { width: 6px; height: 6px; border-radius: 999px; display: block; }',
  '.ov-preview-hint { margin: 0; font-size: 0.82rem; color: var(--ov-text-muted); }',
  '.ov-preview-viewport { flex: 1 1 auto; overflow-x: auto; padding: 10px 12px 16px; max-width: 100%; box-sizing: border-box; }',
  '.ov-preview-stage { width: 100%; max-width: 100%; box-sizing: border-box; margin: 0 auto; border: 1px dashed var(--ov-border); border-radius: var(--ov-radius); overflow: hidden; transition: width 120ms ease; }',
  '.ov-preview-stage .ov-board { min-height: calc(100vh - 164px); height: calc(100vh - 164px); max-height: calc(100vh - 164px); }',
].join('\n');

export async function buildUiPreview(options: BuildUiPreviewOptions = {}): Promise<BuildUiPreviewResult> {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const outPath = path.resolve(options.outPath ?? DEFAULT_PREVIEW_OUT_PATH);
  const scenarios = buildPreviewScenarios();

  const stdinContents = [
    "import { mountReactBoard } from './packages/ui/src/react-mount.tsx';",
    `const SCENARIOS = ${serializeSafeJson(scenarios)};`,
    `const THEME_PRESETS = ${serializeSafeJson(PREVIEW_THEME_PRESETS)};`,
    `const OVERSEER_VERSION = ${serializeSafeJson(OVERSEER_VERSION)};`,
    `const bootstrapPreviewBrowser = ${bootstrapPreviewBrowser.toString()};`,
    'bootstrapPreviewBrowser(mountReactBoard, SCENARIOS, THEME_PRESETS, OVERSEER_VERSION);',
    '',
  ].join('\n');

  const bundled = await esbuild.build({
    stdin: { contents: stdinContents, resolveDir: repoRoot, loader: 'js' },
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, write: false,
  });

  const jsOutput = bundled.outputFiles[0];
  if (!jsOutput) throw new Error('[ui:preview] esbuild 未生成浏览器预览脚本。');

  const boardCss = fs.readFileSync(path.join(repoRoot, 'packages', 'ui', 'src', 'board.css'), 'utf8');
  const html = [
    '<!doctype html>', '<html lang="zh-CN">', '<head>',
    '  <meta charset="utf-8">', '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>AGY Overseer v${OVERSEER_VERSION} · 离线看板原型预览</title>`,
    `  <style>\n${escapeInlineCss(`${boardCss.trim()}\n${PREVIEW_CHROME_CSS}`)}\n  </style>`, '</head>', '<body>',
    '  <div class="ov-preview-shell">',
    '    <header id="preview-topbar" class="ov-preview-topbar"></header>',
    '    <div class="ov-preview-viewport">',
    '      <div id="preview-stage" class="ov-preview-stage">',
    '        <main id="overseer-root" data-preview="offline"></main>',
    '      </div>', '    </div>', '  </div>',
    `  <script>\n${escapeInlineJs(jsOutput.text.trim())}\n  </script>`, '</body>', '</html>', '',
  ].join('\n');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  return { outPath, htmlBytes: Buffer.byteLength(html, 'utf8'), scenarioCount: scenarios.length };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const result = await buildUiPreview();
  const relOut = path.relative(REPO_ROOT, result.outPath).replaceAll('\\', '/');
  console.log(`[ui:preview] 已生成离线看板预览：${relOut} (${result.htmlBytes} B, ${result.scenarioCount} scenarios)`);
}
