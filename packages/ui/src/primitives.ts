// packages/ui/src/primitives.ts — 纯浏览器 DOM 原语、宿主主题样式、展示枚举、盲审与出点判定

import {
  BOARD_EXIT_CLASS_META,
  SUGGESTED_ACTION_LABELS,
  isEphemeralRun,
  isTerminalRunStatus,
  type BoardCaseExitClass,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type BoardExitClassMeta,
  type BoardPostProjection,
  type BoardRunProjection,
  type BoardSuggestedAction,
} from '@ovsr/protocol/ui';

export interface UiStyleLike {
  setProperty?(name: string, value: string): void;
  colorScheme?: string;
}

export interface UiElementLike {
  readonly tagName?: string;
  textContent: string | null;
  value?: string;
  disabled?: boolean;
  readonly clientWidth?: number;
  scrollTop?: number;
  readonly style?: UiStyleLike;
  readonly dataset?: Record<string, string | undefined>;
  readonly children?: ArrayLike<UiElementLike>;
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  removeAttribute?(name: string): void;
  appendChild(child: UiElementLike | UiTextNodeLike): unknown;
  replaceChildren(...nodes: Array<UiElementLike | UiTextNodeLike>): void;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  focus?(): void;
  querySelector?(selector: string): UiElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<UiElementLike>;
}

export interface UiTextNodeLike {
  textContent: string | null;
}

export interface UiDocumentLike {
  readonly documentElement?: UiElementLike | null;
  readonly head?: UiElementLike | null;
  readonly activeElement?: UiElementLike | null;
  readonly visibilityState?: string;
  createElement(tagName: string): UiElementLike;
  createTextNode?(data: string): UiTextNodeLike;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  getElementById?(id: string): UiElementLike | null;
}

export interface UiResizeObserverLike {
  observe(target: UiElementLike): void;
  disconnect(): void;
}

export interface UiWindowLike {
  readonly innerWidth?: number;
  readonly ResizeObserver?: new (callback: () => void) => UiResizeObserverLike;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  setInterval?(cb: () => void, ms: number): unknown;
  clearInterval?(id: unknown): void;
}

export interface HostContextLike {
  readonly theme?: 'light' | 'dark' | string;
  readonly styles?: {
    readonly variables?: Readonly<Record<string, string | undefined>>;
    readonly css?: {
      readonly fonts?: string;
    };
  };
  readonly displayMode?: string;
  readonly availableDisplayModes?: readonly string[];
  readonly containerDimensions?: {
    readonly width?: number;
    readonly maxWidth?: number;
  };
}

export interface HostCapabilitiesLike {
  readonly serverTools?: unknown;
  readonly openLinks?: unknown;
  readonly displayModes?: readonly string[];
}

export interface McpToolResultLike {
  readonly isError?: boolean;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly content?: readonly Readonly<Record<string, unknown>>[];
}

export interface McpAppLike {
  ontoolinput?: ((params: Readonly<Record<string, unknown>>) => void) | undefined;
  ontoolresult?: ((params: McpToolResultLike) => void) | undefined;
  onhostcontextchanged?: ((ctx: HostContextLike) => void) | undefined;
  connect?(): Promise<unknown>;
  getHostCapabilities?(): HostCapabilitiesLike | undefined;
  getHostContext?(): HostContextLike | undefined;
  callServerTool?(params: {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
  }): Promise<McpToolResultLike>;
  requestDisplayMode?(params: { readonly mode: string }): Promise<unknown>;
}

export const WIDE_LAYOUT_BREAKPOINT_PX = 920 as const;
export const BLIND_MASK_NOTICE = '盲审进行中（齐卷广播前已屏蔽内容）' as const;

const VALID_EXIT_CLASS_SET: ReadonlySet<string> = new Set<BoardCaseExitClass>([
  'converged',
  'needs_ruling',
  'fault',
  'interrupted',
]);

const VALID_SUGGESTED_ACTION_SET: ReadonlySet<string> = new Set<BoardSuggestedAction>([
  'close',
  'resume',
  'resume:rework',
  'resume:review',
  'resume:publish',
  'release',
]);

export function createEl(
  doc: UiDocumentLike,
  tag: string,
  attrs?: Readonly<Record<string, string | undefined | null>>,
  text?: string,
): UiElementLike {
  const el = doc.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val !== undefined && val !== null) {
        el.setAttribute(key, val);
      }
    }
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

export function appendText(doc: UiDocumentLike, parent: UiElementLike, text: string): void {
  if (doc.createTextNode) {
    parent.appendChild(doc.createTextNode(text));
    return;
  }
  const span = doc.createElement('span');
  span.textContent = text;
  parent.appendChild(span);
}

/** 将宿主主题、CSS 变量与字体安全应用到文档根元素（纯 DOM，零原始 HTML 写入）。 */
export function applyHostThemeAndStyles(
  context: HostContextLike | undefined | null,
  doc?: UiDocumentLike | null,
): void {
  const activeDoc =
    doc ?? (globalThis as unknown as { document?: UiDocumentLike }).document ?? null;
  if (!context || !activeDoc) return;

  const docEl = activeDoc.documentElement;
  if (docEl) {
    if (context.theme === 'dark' || context.theme === 'light') {
      docEl.setAttribute('data-theme', context.theme);
      if (docEl.style) {
        docEl.style.colorScheme = context.theme;
      }
    }
    const vars = context.styles?.variables;
    if (vars && typeof vars === 'object' && docEl.style?.setProperty) {
      for (const [key, value] of Object.entries(vars)) {
        if (key.startsWith('--') && typeof value === 'string' && value.length > 0) {
          docEl.style.setProperty(key, value);
        }
      }
    }
  }

  const fontCss = context.styles?.css?.fonts;
  if (typeof fontCss === 'string' && fontCss.trim().length > 0 && activeDoc.head) {
    const existing = activeDoc.getElementById?.('ovsr-host-fonts');
    if (existing) {
      existing.textContent = fontCss;
    } else {
      const styleEl = activeDoc.createElement('style');
      styleEl.setAttribute('id', 'ovsr-host-fonts');
      styleEl.textContent = fontCss;
      activeDoc.head.appendChild(styleEl);
    }
  }
}

/** 判断宿主是否支持辅助面板 / 扩展展示模式切换。 */
export function canUseAuxPane(
  appOrCapabilities?: McpAppLike | HostCapabilitiesLike | null,
  hostContext?: HostContextLike | null,
): boolean {
  const ctx =
    hostContext ??
    (appOrCapabilities && 'getHostContext' in appOrCapabilities
      ? appOrCapabilities.getHostContext?.()
      : undefined);
  const caps =
    appOrCapabilities && 'getHostCapabilities' in appOrCapabilities
      ? appOrCapabilities.getHostCapabilities?.()
      : (appOrCapabilities as HostCapabilitiesLike | undefined | null);

  const modes = ctx?.availableDisplayModes ?? caps?.displayModes;
  if (Array.isArray(modes)) {
    return modes.includes('fullscreen') || modes.includes('pip');
  }
  if (appOrCapabilities && 'requestDisplayMode' in appOrCapabilities) {
    return typeof appOrCapabilities.requestDisplayMode === 'function' && Boolean(ctx?.displayMode);
  }
  return false;
}

/** 将本地 Windows / POSIX 路径纯字符串规范化为安全 file:/// URI。 */
export function toFileUri(filePath: string): string {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
  if (trimmed.length === 0) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;

  const encodeSeg = (seg: string): string =>
    encodeURIComponent(seg).replace(/%3A/gi, ':');

  // UNC 路径：\\server\share\path
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    const parts = trimmed
      .replace(/^[\\/]+/, '')
      .split(/[\\/]+/)
      .filter((s) => s.length > 0);
    if (parts.length === 0) return 'file:///';
    const [host, ...rest] = parts;
    return `file://${host}/${rest.map(encodeSeg).join('/')}`;
  }

  const slashPath = trimmed.replaceAll('\\', '/');
  // Windows 盘符路径：C:/foo/bar
  if (/^[A-Za-z]:(?:\/|$)/.test(slashPath)) {
    const drive = slashPath.slice(0, 2);
    const rest = slashPath
      .slice(2)
      .split('/')
      .filter((s) => s.length > 0)
      .map(encodeSeg)
      .join('/');
    return rest.length > 0 ? `file:///${drive}/${rest}` : `file:///${drive}/`;
  }

  const normalized = slashPath.startsWith('/') ? slashPath : `/${slashPath}`;
  const encoded = normalized
    .split('/')
    .map((seg) => (seg.length > 0 ? encodeURIComponent(seg) : ''))
    .join('/');
  return `file://${encoded}`;
}

export interface ResolvedCaseExitDisplay {
  readonly exitClass: BoardCaseExitClass;
  readonly meta: BoardExitClassMeta;
  readonly reason: string;
  readonly timePrefix: string;
  readonly isFallback: boolean;
}

/**
 * 解析 Case 展示出点：
 * - running：清除旧出点（返回 null）；
 * - waiting：优先可信结构化 exit.class，缺失或非法（含旧 review_completed/published）保守回退 needs_ruling；
 * - closed：仅具备合法结构化 exit 才展示分类与徽章，时间前缀始终保留「结案」。
 */
export function resolveCaseExitDisplay(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'>,
): ResolvedCaseExitDisplay | null {
  if (caseItem.state === 'running') {
    return null;
  }

  const rawExit = caseItem.exit;
  const hasValidExit =
    rawExit !== null &&
    rawExit !== undefined &&
    typeof rawExit === 'object' &&
    typeof rawExit.class === 'string' &&
    VALID_EXIT_CLASS_SET.has(rawExit.class);

  if (hasValidExit) {
    const exitClass = rawExit.class as BoardCaseExitClass;
    const meta = BOARD_EXIT_CLASS_META[exitClass];
    const reason =
      typeof rawExit.reason === 'string' && rawExit.reason.trim().length > 0
        ? rawExit.reason.trim()
        : (caseItem.reason ?? exitClass);
    return {
      exitClass,
      meta,
      reason,
      timePrefix: caseItem.state === 'closed' ? '结案' : meta.timePrefix,
      isFallback: false,
    };
  }

  if (caseItem.state === 'waiting') {
    const meta = BOARD_EXIT_CLASS_META.needs_ruling;
    const reason =
      typeof caseItem.reason === 'string' && caseItem.reason.trim().length > 0
        ? caseItem.reason.trim()
        : 'needs_ruling';
    return {
      exitClass: 'needs_ruling',
      meta,
      reason,
      timePrefix: meta.timePrefix,
      isFallback: true,
    };
  }

  // closed 且无结构化 exit：不伪造分类徽章
  return null;
}

export interface ResolvedSuggestedAction {
  readonly action: BoardSuggestedAction;
  readonly label: string;
}

/** 从结构化 exit.suggestedActions 提取合法枚举、按顺序去重、最多 3 项，映射精确中文文案。 */
export function extractSuggestedActions(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'exit'>,
): readonly ResolvedSuggestedAction[] {
  if (caseItem.state === 'running') return [];
  const raw = caseItem.exit?.suggestedActions;
  if (!Array.isArray(raw)) return [];

  const result: ResolvedSuggestedAction[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_SUGGESTED_ACTION_SET.has(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    const action = item as BoardSuggestedAction;
    result.push({ action, label: SUGGESTED_ACTION_LABELS[action] });
    if (result.length >= 3) break;
  }
  return result;
}

/**
 * 提取未停稳占位 unresolvedRunIds：
 * 优先顶层数组（空数组 [] 具有明确清除语义，严禁回退 exit.unresolvedRunIds），
 * 仅顶层非数组时回退 exit.unresolvedRunIds。
 */
export function resolveUnresolvedRunIds(
  caseItem: {
    readonly unresolvedRunIds?: readonly string[] | null;
    readonly exit?: { readonly unresolvedRunIds?: readonly string[] | null } | null;
  },
): readonly string[] {
  const source = Array.isArray(caseItem.unresolvedRunIds)
    ? caseItem.unresolvedRunIds
    : Array.isArray(caseItem.exit?.unresolvedRunIds)
      ? caseItem.exit.unresolvedRunIds
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of source) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const BLIND_DERIVED_QUESTION_KINDS: ReadonlySet<string> = new Set([
  'ask_human',
  'ask',
  'handover',
  'ask_return',
]);

/** 判断 Run 是否处于盲审隐藏保护期（精确按未公开征询 triggerPostId 比对，不误伤已公开历史轮次）。 */
export function isRunBlindHidden(
  run: Pick<
    BoardRunProjection | BoardEmbeddedCaseRun,
    'hidden' | 'blindPending' | 'visibilityReason' | 'triggerPostId' | 'purpose'
  >,
  parentCase?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
  unpublishedSolicitIds?: ReadonlySet<number>,
): boolean {
  if (
    run.hidden === true ||
    run.blindPending === true ||
    run.visibilityReason === 'blind_review_pending'
  ) {
    return true;
  }
  if (!parentCase && (!unpublishedSolicitIds || unpublishedSolicitIds.size === 0)) {
    return false;
  }

  const solicitId = parentCase?.blockingBlind?.solicitPostId ?? null;
  if (typeof run.triggerPostId === 'number') {
    if (unpublishedSolicitIds && unpublishedSolicitIds.has(run.triggerPostId)) {
      return true;
    }
    if (solicitId !== null && run.triggerPostId === solicitId) {
      return true;
    }
    // 明确携带其他已公开征询的 triggerPostId（如 R1），严禁误判为 R2 盲审隐藏
    return false;
  }

  // 仅在缺失 triggerPostId 时作为保守兜底
  if (parentCase?.blockingBlind?.blocked === true && run.purpose === 'review') {
    return true;
  }
  return false;
}

/**
 * 判断 Post 是否应因盲审屏蔽（即使缺少显式 hidden 标记）：
 * 覆盖 reply、delivery、真实 Store 结构的 question 派生帖（payload.kind 属 ask_human/ask/handover/ask_return）
 * 以及任何 sourceRunId 归属盲审隐藏 Run 的帖。
 */
export function isPostBlindHidden(
  post: BoardPostProjection,
  caseItem?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
  blindSolicitIds?: ReadonlySet<number>,
  blindRunIds?: ReadonlySet<string>,
  blindPostIds?: ReadonlySet<number>,
): boolean {
  if (blindPostIds?.has(post.id)) return true;
  if (post.hidden === true || post.blindPending === true) return true;
  if (post.payload['blindPending'] === true || post.payload['reason'] === 'blind_review_pending') {
    return true;
  }
  if (typeof post.sourceRunId === 'string' && blindRunIds?.has(post.sourceRunId)) {
    return true;
  }

  const payloadKind = typeof post.payload['kind'] === 'string' ? post.payload['kind'] : '';
  const isBlindDerivedPost =
    post.kind === 'reply' ||
    post.kind === 'delivery' ||
    post.kind === 'ask' ||
    post.kind === 'handover' ||
    (post.kind === 'question' && BLIND_DERIVED_QUESTION_KINDS.has(payloadKind));

  if (!isBlindDerivedPost) return false;

  const activeSolicitId = caseItem?.blockingBlind?.solicitPostId ?? null;
  if (activeSolicitId !== null && post.refPostId === activeSolicitId) {
    return true;
  }
  if (blindSolicitIds && post.refPostId !== null && blindSolicitIds.has(post.refPostId)) {
    return true;
  }
  return false;
}

export interface UiBlindHiddenSets {
  readonly unpublishedSolicitIds: ReadonlySet<number>;
  readonly hiddenPostIds: ReadonlySet<number>;
  readonly hiddenRunIds: ReadonlySet<string>;
}

/**
 * 统一计算盲审关联隐藏闭环（对齐 Store buildBlindVisibilityContext）：
 * 从未公开独立征询 Q 出发，沿 refPostId / triggerPostId / sourceRunId / parentRunId / originRunId / askPostId / solicitPostId
 * 不动点传播至全部子 ask、子 Run、子回复、ask_return 与 delivery，即使缺少显式 hidden 标记也严格屏蔽。
 */
export function computeBlindHiddenSets(
  posts: readonly BoardPostProjection[],
  runs: readonly BoardEmbeddedCaseRun[],
  caseItem?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
): UiBlindHiddenSets {
  const unpublishedSolicitIds = collectUnpublishedBlindSolicitIds(posts, caseItem);
  const hiddenPostIds = new Set<number>();
  const hiddenRunIds = new Set<string>();

  for (const r of runs) {
    if (isRunBlindHidden(r, caseItem, unpublishedSolicitIds)) {
      hiddenRunIds.add(r.runId);
    }
  }
  for (const p of posts) {
    const isExplicitHidden =
      p.hidden === true ||
      p.blindPending === true ||
      p.payload['blindPending'] === true ||
      p.payload['reason'] === 'blind_review_pending';
    const isDirectFromUnpublished =
      p.refPostId !== null &&
      unpublishedSolicitIds.has(p.refPostId) &&
      p.kind !== 'broadcast' &&
      (p.kind !== 'gather' || p.payload['kind'] === 'ask_gather');
    if (isExplicitHidden || isDirectFromUnpublished) {
      hiddenPostIds.add(p.id);
      if (typeof p.sourceRunId === 'string' && p.sourceRunId.length > 0) {
        hiddenRunIds.add(p.sourceRunId);
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const r of runs) {
      if (hiddenRunIds.has(r.runId)) continue;
      const rawInput = (r as { readonly input?: unknown }).input;
      const inp =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : null;
      const parentRunId = typeof inp?.['parentRunId'] === 'string' ? inp['parentRunId'] : null;
      const tc =
        inp?.['turnContext'] && typeof inp['turnContext'] === 'object'
          ? (inp['turnContext'] as Record<string, unknown>)
          : null;
      const originRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
      const solicitPostId = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;

      if (
        (typeof r.triggerPostId === 'number' && hiddenPostIds.has(r.triggerPostId)) ||
        (parentRunId !== null && hiddenRunIds.has(parentRunId)) ||
        (originRunId !== null && hiddenRunIds.has(originRunId)) ||
        (solicitPostId !== null && unpublishedSolicitIds.has(solicitPostId))
      ) {
        hiddenRunIds.add(r.runId);
        changed = true;
      }
    }

    for (const p of posts) {
      if (hiddenPostIds.has(p.id) || unpublishedSolicitIds.has(p.id)) continue;
      const payload = p.payload;
      const parentRunId = typeof payload['parentRunId'] === 'string' ? payload['parentRunId'] : null;
      const originRunId = typeof payload['originRunId'] === 'string' ? payload['originRunId'] : null;
      const askPostId = typeof payload['askPostId'] === 'number' ? payload['askPostId'] : null;
      const solicitPostId = typeof payload['solicitPostId'] === 'number' ? payload['solicitPostId'] : null;
      const nonPublicGather = p.kind !== 'broadcast' && (p.kind !== 'gather' || payload['kind'] === 'ask_gather');

      if (
        (typeof p.sourceRunId === 'string' && hiddenRunIds.has(p.sourceRunId)) ||
        (p.refPostId !== null && hiddenPostIds.has(p.refPostId)) ||
        (parentRunId !== null && hiddenRunIds.has(parentRunId)) ||
        (originRunId !== null && hiddenRunIds.has(originRunId)) ||
        (askPostId !== null && hiddenPostIds.has(askPostId)) ||
        (solicitPostId !== null && unpublishedSolicitIds.has(solicitPostId) && nonPublicGather)
      ) {
        hiddenPostIds.add(p.id);
        if (typeof p.sourceRunId === 'string' && p.sourceRunId.length > 0 && !hiddenRunIds.has(p.sourceRunId)) {
          hiddenRunIds.add(p.sourceRunId);
        }
        changed = true;
      }
    }
  }

  return { unpublishedSolicitIds, hiddenPostIds, hiddenRunIds };
}

/** 收集 Case 帖列表中尚未广播公开的独立盲审征询 Post ID（用于前端防御性关联屏蔽）。 */
export function collectUnpublishedBlindSolicitIds(
  posts: readonly BoardPostProjection[],
  caseItem?: Pick<BoardCompactCaseProjection, 'blockingBlind'> | null,
): ReadonlySet<number> {
  const publishedRefs = new Set<number>();
  for (const post of posts) {
    if (
      (post.kind === 'broadcast' || post.kind === 'gather') &&
      post.payload['kind'] !== 'ask_gather' &&
      typeof post.refPostId === 'number'
    ) {
      publishedRefs.add(post.refPostId);
    }
  }
  const unpublished = new Set<number>();
  const blockingSolicitId = caseItem?.blockingBlind?.solicitPostId ?? null;
  if (blockingSolicitId !== null && !publishedRefs.has(blockingSolicitId)) {
    unpublished.add(blockingSolicitId);
  }
  for (const post of posts) {
    if (
      (post.kind === 'solicit' || post.kind === 'question') &&
      post.payload['independentReview'] === true &&
      !publishedRefs.has(post.id)
    ) {
      unpublished.add(post.id);
    }
  }
  return unpublished;
}

export function isActiveRun(run: Pick<BoardRunProjection, 'status'>): boolean {
  return !isTerminalRunStatus(run.status);
}

export function formatRunStatusLabel(status: string): string {
  switch (status) {
    case 'starting':
      return '启动中';
    case 'running':
      return '运行中';
    case 'stopping':
      return '停稳中';
    case 'completed':
      return '已完成';
    case 'blocked':
      return '已阻断';
    case 'failed':
      return '已失败';
    case 'cancelled':
      return '已取消';
    case 'unknown':
      return '未停稳';
    default:
      return status;
  }
}

export function formatCaseTemplateLabel(template: string): string {
  switch (template) {
    case 'single':
      return '单次委托';
    case 'consult':
      return '会诊咨询';
    case 'review_loop':
      return '评审闭环';
    case 'salon':
      return '多席沙龙';
    default:
      return template;
  }
}

const EPOCH_MS_STRING_RE = /^\d{11,16}$/;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

/** 解析时间戳字符串为毫秒值，同时兼容 ISO-8601 与 SQLite 历史行输出的纯数字 epoch 毫秒串。 */
export function parseTimestampMs(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && Math.abs(raw) <= MAX_SAFE_DATE_MS ? raw : Number.NaN;
  }
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Number.NaN;
  if (EPOCH_MS_STRING_RE.test(trimmed)) {
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) && Math.abs(asNum) <= MAX_SAFE_DATE_MS ? asNum : Number.NaN;
  }
  return Date.parse(trimmed);
}

export function formatElapsed(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!startedAt) return '—';
  const startMs = parseTimestampMs(startedAt);
  if (!Number.isFinite(startMs)) return '—';
  const endMs = endedAt ? parseTimestampMs(endedAt) : nowMs;
  const diffSec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 格式化时间戳：当日显示 HH:mm:ss，跨午夜非当日显示 MM-DD HH:mm。 */
export function formatClockOrDate(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return '—';
  const ts = parseTimestampMs(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function isEphemeralBoardRun(run: BoardRunProjection | BoardEmbeddedCaseRun): boolean {
  return isEphemeralRun(run);
}

/** 收集单次 Run 的可读警告列表（合并 result.warnings 与 execution.warnings 并去重）。 */
export function collectRunWarnings(
  run: Pick<BoardRunProjection, 'result' | 'execution'>,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushList = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  pushList(run.result?.['warnings']);
  pushList(run.execution?.['warnings']);
  return out;
}

export function makeUiRequestId(prefix = 'ui'): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}
